/*
 * Zero-dependency Canvas 2D thermal-paper receipt PNG renderer (2x DPR).
 *
 * Draws the exact RunReceiptModel onto an offscreen <canvas> with straight-edge thermal
 * paper, zigzag perforated bottom tear, dashed dividers, TOTAL highlight pill, deterministic
 * Code-128 style barcode, and GitHub attribution — avoiding html2canvas / SVG foreignObject
 * font and cross-origin issues in Shadow DOM and WKWebView.
 */

import type { RunReceiptModel } from "./receipt.js";

export const RECEIPT_GITHUB_URL = "https://github.com/BytePioneer-AI/codex-host";
export const RECEIPT_GITHUB_LABEL = "github.com/BytePioneer-AI/codex-host";

/** Standard GitHub Octocat silhouette in a 24x24 viewBox (matching settings/icons.ts). */
export const RECEIPT_GITHUB_OCTOCAT_PATH =
  "M12 .297C5.37.297 0 5.67 0 12.297c0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.043-1.61-4.043-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.237 1.838 1.237 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.467-1.334-5.467-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23a11.5 11.5 0 0 1 3-.405c1.02.005 2.045.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12";
const GITHUB_OCTOCAT_PATH = RECEIPT_GITHUB_OCTOCAT_PATH;

export interface BarcodeBar {
  readonly x: number;
  readonly width: number;
}

export interface BarcodeLayout {
  readonly totalUnits: number;
  readonly bars: readonly BarcodeBar[];
}

/**
 * Generates deterministic Code-128 style bar widths from a real receipt identifier
 * (date range code or session ID) so DOM SVG and exported PNG render identically.
 */
export function buildReceiptBarcode(seed: string): BarcodeLayout {
  const input = seed.trim() || "codexhost";
  let hash = 2_166_136_261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }

  // Code-128 start guard (2-1-1-2-1-4), deterministic payload bars, stop guard (2-3-3-1-1-1-2).
  const widths: number[] = [2, 1, 1, 2, 1, 4];
  let state = hash || 0x9e3779b9;
  const payloadPairs = 26;
  for (let i = 0; i < payloadPairs; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    const barW = (state & 3) === 0 ? 3 : (state & 1) === 0 ? 2 : 1;
    const gapW = ((state >>> 4) & 3) === 0 ? 3 : ((state >>> 2) & 1) === 0 ? 2 : 1;
    widths.push(barW, gapW);
  }
  widths.push(2, 3, 3, 1, 1, 1, 2);

  const bars: BarcodeBar[] = [];
  let x = 0;
  for (let i = 0; i < widths.length; i++) {
    const w = widths[i]!;
    if (i % 2 === 0) bars.push({ x, width: w });
    x += w;
  }
  return { totalUnits: x, bars };
}

export interface RenderReceiptCanvasOptions {
  readonly receipt: RunReceiptModel;
  readonly theme: "light" | "dark";
  readonly scale?: number;
  readonly document?: Document;
}

interface Palette {
  backdrop: string;
  paper: string;
  paperEdge: string;
  shadow: string;
  text: string;
  muted: string;
  subtle: string;
  accent: string;
  badgeBg: string;
  dashed: string;
  totalBg: string;
  barcode: string;
}

const LIGHT_PALETTE: Palette = {
  backdrop: "#eae8e2",
  paper: "#f6f5f1",
  paperEdge: "rgba(15, 23, 42, 0.08)",
  shadow: "rgba(15, 23, 42, 0.15)",
  text: "#141413",
  muted: "#65645f",
  subtle: "#87857f",
  accent: "#0b75d1",
  badgeBg: "rgba(11, 117, 209, 0.12)",
  dashed: "rgba(15, 23, 42, 0.17)",
  totalBg: "rgba(15, 23, 42, 0.055)",
  barcode: "rgba(20, 20, 19, 0.78)",
};

const DARK_PALETTE: Palette = {
  backdrop: "#111113",
  paper: "#1c1c1e",
  paperEdge: "rgba(255, 255, 255, 0.09)",
  shadow: "rgba(0, 0, 0, 0.56)",
  text: "#ececef",
  muted: "#a1a1aa",
  subtle: "#787882",
  accent: "#66aaf9",
  badgeBg: "rgba(102, 170, 249, 0.15)",
  dashed: "rgba(255, 255, 255, 0.18)",
  totalBg: "rgba(255, 255, 255, 0.07)",
  barcode: "rgba(236, 236, 239, 0.76)",
};

const MONO_FONT =
  'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

const PAPER_WIDTH = 360;
const PAD_X = 22;
const OUTER_X = 28;
const OUTER_TOP = 26;
const OUTER_BOTTOM = 30;
const TEAR_DEPTH = 7;
const TEAR_STEP = 12;

function fontSpec(size: number, weight = 400): string {
  return `${weight} ${size}px ${MONO_FONT}`;
}

function measure(ctx: CanvasRenderingContext2D, text: string, font: string): number {
  ctx.font = font;
  return ctx.measureText(text).width;
}

function truncateText(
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

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  font: string,
  maxLines = 4,
): string[] {
  if (!text) return [];
  ctx.font = font;
  if (ctx.measureText(text).width <= maxWidth) return [text];
  const lines: string[] = [];
  let current = "";
  for (const ch of text) {
    const candidate = current + ch;
    if (current.length > 0 && ctx.measureText(candidate).width > maxWidth) {
      lines.push(current.trimEnd());
      if (lines.length >= maxLines - 1) {
        const rest = text.slice(lines.join("").length).trimStart();
        lines.push(truncateText(ctx, rest || ch, maxWidth, font));
        return lines;
      }
      current = ch === " " ? "" : ch;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current.trimEnd());
  return lines;
}

function fillRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
  ctx.fill();
}

function traceReceiptPaperPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  bodyH: number,
): void {
  const r = 2;
  const bottomY = y + bodyH;
  const steps = Math.floor(w / TEAR_STEP);
  const actualStep = w / steps;

  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, bottomY);
  for (let i = steps - 1; i >= 0; i--) {
    const midX = x + (i + 0.5) * actualStep;
    const leftX = x + i * actualStep;
    ctx.lineTo(midX, bottomY + TEAR_DEPTH);
    ctx.lineTo(leftX, bottomY);
  }
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawDashedDivider(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  color: string,
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(x, y + 0.5);
  ctx.lineTo(x + w, y + 0.5);
  ctx.stroke();
  ctx.restore();
}

function drawCenteredTracked(
  ctx: CanvasRenderingContext2D,
  text: string,
  centerX: number,
  y: number,
  tracking: number,
): void {
  if (tracking <= 0) {
    ctx.textAlign = "center";
    ctx.fillText(text, centerX, y);
    return;
  }
  const chars = [...text];
  const widths = chars.map((ch) => ctx.measureText(ch).width);
  const totalWidth =
    widths.reduce((sum, w) => sum + w, 0) + Math.max(0, chars.length - 1) * tracking;
  ctx.textAlign = "left";
  let cursor = centerX - totalWidth / 2;
  for (let i = 0; i < chars.length; i++) {
    ctx.fillText(chars[i]!, cursor, y);
    cursor += widths[i]! + tracking;
  }
}

/**
 * Renders a RunReceiptModel onto an offscreen HTMLCanvasElement at 2x DPR (default).
 * Draws all currently displayed line items in full height without scroll clipping.
 */
export function renderRunReceiptToCanvas(options: RenderReceiptCanvasOptions): HTMLCanvasElement {
  const { receipt, theme } = options;
  const scale = options.scale ?? 2;
  const doc = options.document ?? globalThis.document;
  const palette = theme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
  const canvas = doc.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.width = (PAPER_WIDTH + OUTER_X * 2) * scale;
    canvas.height = 480 * scale;
    return canvas;
  }

  const contentW = PAPER_WIDTH - PAD_X * 2;
  const titleFont = fontSpec(15.5, 700);
  const subFont = fontSpec(12, 400);

  const titleLines = wrapText(ctx, receipt.title, contentW, titleFont, 2);
  const subtitleLines = receipt.subtitle
    ? wrapText(ctx, receipt.subtitle, contentW, subFont, 2)
    : [];

  // Pass 1: compute exact paper body height so the canvas fits all items without cropping.
  let bodyH = 24; // top padding
  bodyH += 14; // eyebrow
  bodyH += 5 + titleLines.length * 21;
  if (subtitleLines.length > 0) bodyH += 4 + subtitleLines.length * 17;
  bodyH += 5 + 15; // timestamp
  bodyH += 16; // header bottom pad + divider
  bodyH += 12 + 14 + 7; // column headings
  if (receipt.items.length === 0) {
    bodyH += 26;
  } else {
    for (let i = 0; i < receipt.items.length; i++) {
      const item = receipt.items[i]!;
      bodyH += 18;
      if (item.extraAmounts?.length) bodyH += item.extraAmounts.length * 16;
      if (item.detail) bodyH += 15;
      if (i < receipt.items.length - 1) bodyH += 8;
    }
  }
  bodyH += 14; // items bottom pad + divider
  bodyH += 13; // summary top pad
  for (let i = 0; i < receipt.summary.length; i++) {
    bodyH += 19;
    if (i < receipt.summary.length - 1) bodyH += 4;
  }
  bodyH += 13; // summary bottom pad + divider
  bodyH += 13; // total top pad
  bodyH += 44; // TOTAL highlight pill
  bodyH += 13; // total bottom pad + divider
  bodyH += 14; // barcode top pad
  bodyH += 28; // barcode bars
  bodyH += 7 + 14; // barcode code line
  bodyH += 12 + 16; // GitHub Octocat + repo link
  bodyH += 16; // bottom pad before zigzag tear

  const logicalW = PAPER_WIDTH + OUTER_X * 2;
  const logicalH = OUTER_TOP + bodyH + TEAR_DEPTH + OUTER_BOTTOM;
  canvas.width = Math.round(logicalW * scale);
  canvas.height = Math.round(logicalH * scale);

  ctx.scale(scale, scale);
  ctx.textBaseline = "top";

  // Studio backdrop
  ctx.fillStyle = palette.backdrop;
  ctx.fillRect(0, 0, logicalW, logicalH);

  // Straight-edge paper + zigzag bottom tear with soft drop shadow
  ctx.save();
  ctx.shadowColor = palette.shadow;
  ctx.shadowBlur = 24;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = palette.paper;
  traceReceiptPaperPath(ctx, OUTER_X, OUTER_TOP, PAPER_WIDTH, bodyH);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = palette.paperEdge;
  ctx.lineWidth = 1;
  traceReceiptPaperPath(ctx, OUTER_X + 0.5, OUTER_TOP + 0.5, PAPER_WIDTH - 1, bodyH - 0.5);
  ctx.stroke();
  ctx.restore();

  const leftX = OUTER_X + PAD_X;
  const rightX = OUTER_X + PAPER_WIDTH - PAD_X;
  const centerX = OUTER_X + PAPER_WIDTH / 2;
  let y = OUTER_TOP + 24;

  // Header
  ctx.fillStyle = palette.subtle;
  ctx.font = fontSpec(10.5, 500);
  drawCenteredTracked(ctx, receipt.eyebrow, centerX, y, 1.4);
  y += 14 + 5;

  ctx.fillStyle = palette.text;
  ctx.font = titleFont;
  ctx.textAlign = "center";
  for (const line of titleLines) {
    ctx.fillText(line, centerX, y);
    y += 21;
  }

  if (subtitleLines.length > 0) {
    y += 4;
    ctx.fillStyle = palette.muted;
    ctx.font = subFont;
    for (const line of subtitleLines) {
      ctx.fillText(line, centerX, y);
      y += 17;
    }
  }

  y += 5;
  ctx.fillStyle = palette.subtle;
  ctx.font = fontSpec(11, 400);
  ctx.textAlign = "center";
  ctx.fillText(receipt.timestamp, centerX, y);
  y += 15 + 16;

  // Divider 1
  drawDashedDivider(ctx, leftX, y, contentW, palette.dashed);
  y += 12;

  // Column headings
  ctx.fillStyle = palette.subtle;
  ctx.font = fontSpec(10.5, 500);
  ctx.textAlign = "left";
  ctx.fillText(receipt.itemHeading, leftX, y);
  ctx.textAlign = "right";
  ctx.fillText(receipt.amountHeading, rightX, y);
  y += 14 + 7;

  // Line items (clean two-column alignment: left name, right amount)
  const itemLabelFont = fontSpec(12.5, 400);
  const itemAmtFont = fontSpec(12.5, 500);
  const itemDetailFont = fontSpec(11, 400);

  if (receipt.items.length === 0) {
    ctx.fillStyle = palette.muted;
    ctx.font = fontSpec(12, 400);
    ctx.textAlign = "center";
    ctx.fillText("—", centerX, y + 4);
    y += 26;
  } else {
    for (let i = 0; i < receipt.items.length; i++) {
      const item = receipt.items[i]!;
      const indent = item.indented ? 10 : 0;
      const color = item.accent ? palette.accent : item.muted ? palette.muted : palette.text;

      const amtW = measure(ctx, item.amount, itemAmtFont);
      const maxLabelW = Math.max(40, contentW - indent - amtW - 12);

      ctx.fillStyle = color;
      ctx.font = itemLabelFont;
      ctx.textAlign = "left";
      ctx.fillText(truncateText(ctx, item.label, maxLabelW, itemLabelFont), leftX + indent, y);

      ctx.fillStyle = color;
      ctx.font = itemAmtFont;
      ctx.textAlign = "right";
      ctx.fillText(item.amount, rightX, y);
      y += 18;
      if (item.extraAmounts?.length) {
        for (const extra of item.extraAmounts) {
          ctx.fillText(extra, rightX, y);
          y += 16;
        }
      }

      if (item.detail) {
        ctx.fillStyle = palette.muted;
        ctx.font = itemDetailFont;
        ctx.textAlign = "left";
        ctx.fillText(
          truncateText(ctx, item.detail, contentW - 8 - indent, itemDetailFont),
          leftX + 8 + indent,
          y,
        );
        y += 15;
      }
      if (i < receipt.items.length - 1) y += 8;
    }
  }

  y += 14;
  drawDashedDivider(ctx, leftX, y, contentW, palette.dashed);
  y += 13;

  // Summary rows
  const sumLabelFont = fontSpec(12, 400);
  const sumValFont = fontSpec(12, 500);
  const badgeFont = fontSpec(10.5, 500);

  for (let i = 0; i < receipt.summary.length; i++) {
    const row = receipt.summary[i]!;
    const labelColor = row.accent ? palette.accent : palette.muted;
    const valColor = row.accent ? palette.accent : palette.text;

    const valW = measure(ctx, row.value, sumValFont);
    const badgeW = row.badge ? measure(ctx, row.badge, badgeFont) + 18 : 0;
    const maxLabelW = Math.max(40, contentW - valW - badgeW - 10);
    const drawnLabel = truncateText(ctx, row.label, maxLabelW, sumLabelFont);

    ctx.fillStyle = labelColor;
    ctx.font = sumLabelFont;
    ctx.textAlign = "left";
    ctx.fillText(drawnLabel, leftX, y + 2);

    if (row.badge) {
      const lblW = measure(ctx, drawnLabel, sumLabelFont);
      const pillW = measure(ctx, row.badge, badgeFont) + 12;
      const pillX = leftX + lblW + 6;
      ctx.fillStyle = palette.badgeBg;
      fillRoundRect(ctx, pillX, y + 1, pillW, 16, 8);
      ctx.fillStyle = palette.accent;
      ctx.font = badgeFont;
      ctx.textAlign = "center";
      ctx.fillText(row.badge, pillX + pillW / 2, y + 3);
    }

    ctx.fillStyle = valColor;
    ctx.font = sumValFont;
    ctx.textAlign = "right";
    ctx.fillText(
      truncateText(ctx, row.value, Math.max(60, contentW * 0.58), sumValFont),
      rightX,
      y + 2,
    );
    y += 19;
    if (i < receipt.summary.length - 1) y += 4;
  }

  y += 13;
  drawDashedDivider(ctx, leftX, y, contentW, palette.dashed);
  y += 13;

  // TOTAL highlight pill
  ctx.fillStyle = palette.totalBg;
  fillRoundRect(ctx, leftX, y, contentW, 44, 10);

  ctx.fillStyle = palette.text;
  ctx.font = fontSpec(12, 700);
  ctx.textAlign = "left";
  ctx.fillText(receipt.totalLabel, leftX + 16, y + 16);

  ctx.font = fontSpec(20, 700);
  ctx.textAlign = "right";
  ctx.fillText(receipt.totalValue, rightX - 16, y + 11);
  y += 44 + 13;

  drawDashedDivider(ctx, leftX, y, contentW, palette.dashed);
  y += 14;

  // Code-128 style barcode
  const barcode = buildReceiptBarcode(receipt.barcodeValue);
  const barcodeW = Math.min(contentW - 24, 232);
  const unitW = barcodeW / barcode.totalUnits;
  const barcodeStartX = centerX - barcodeW / 2;
  ctx.fillStyle = palette.barcode;
  for (const bar of barcode.bars) {
    ctx.fillRect(barcodeStartX + bar.x * unitW, y, Math.max(0.75, bar.width * unitW), 28);
  }
  y += 28 + 7;

  // Minimal code line under barcode
  ctx.fillStyle = palette.subtle;
  ctx.font = fontSpec(10.5, 400);
  drawCenteredTracked(
    ctx,
    truncateText(ctx, receipt.barcodeValue, contentW - 24, fontSpec(10.5, 400)),
    centerX,
    y,
    0.8,
  );
  y += 14 + 12;

  // GitHub Octocat icon + repository link
  const ghFont = fontSpec(10.5, 500);
  const ghTextW = measure(ctx, RECEIPT_GITHUB_LABEL, ghFont);
  const iconSize = 13;
  const ghGap = 6;
  const ghTotalW = iconSize + ghGap + ghTextW;
  const ghStartX = centerX - ghTotalW / 2;

  ctx.save();
  ctx.fillStyle = palette.subtle;
  ctx.translate(ghStartX, y + 0.5);
  ctx.scale(iconSize / 24, iconSize / 24);
  if (typeof Path2D === "function") {
    ctx.fill(new Path2D(GITHUB_OCTOCAT_PATH));
  } else {
    ctx.beginPath();
    ctx.arc(12, 12, 10, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  ctx.fillStyle = palette.subtle;
  ctx.font = ghFont;
  ctx.textAlign = "left";
  ctx.fillText(RECEIPT_GITHUB_LABEL, ghStartX + iconSize + ghGap, y + 1);

  return canvas;
}

/** Encodes a rendered receipt canvas as a PNG Blob. */
export function renderRunReceiptPngBlob(options: RenderReceiptCanvasOptions): Promise<Blob> {
  const canvas = renderRunReceiptToCanvas(options);
  return new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Failed to encode receipt PNG"));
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

/** Builds a clean download filename like `codexhost-usage-receipt-2026-12-22.png`. */
export function receiptFileName(receipt: RunReceiptModel): string {
  const safe = receipt.fileDate.replace(/[^0-9A-Za-z_-]/gu, "-") || "receipt";
  return `codexhost-usage-receipt-${safe}.png`;
}

/** Triggers a browser download for a generated Blob. */
export function downloadBlob(document: Document, filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
