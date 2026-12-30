/*
 * Self-contained offline interactive HTML generator for sharing a CodexHost Annual Journal
 * as a persistent `web` Artifact (compatible with `*.chost.page` strict `connect-src 'none'` CSP
 * and local sandboxed `srcdoc` preview).
 *
 * UI motion and segmented-control references informed by PickUI curated patterns
 * (`affectui-segmented-control`, `coss-ui-segmented-control`, `smoothui-button-copy`).
 */

import type { AnnualReportClassification, AnnualReportResult } from "@codexhost/shared-contracts";

import {
  RECEIPT_GITHUB_LABEL,
  RECEIPT_GITHUB_OCTOCAT_PATH,
  RECEIPT_GITHUB_URL,
} from "../receipt-image.js";
import annualReportCss from "./annual-report.css";
import { OTTO_POSTMARK_DAY_URI, OTTO_TRAIN_DAY_URI, OTTO_TRAIN_NIGHT_URI } from "./otto-assets.js";
import {
  buildAnnualPagePlan,
  canDisplayUsd,
  formatAnnualInteger,
  formatAnnualUsd,
  formatHeroVolume,
  resolveArchetypeDisplay,
  resolveJournalTitle,
  type AnnualReportFormatContext,
  type AnnualReportPrivacy,
  type AnnualReportTheme,
} from "./model.js";
import { renderAnnualReportStoryPage } from "./pages.js";

export interface BuildAnnualShareHtmlOptions {
  readonly document: Document;
  readonly report: AnnualReportResult;
  readonly classification: AnnualReportClassification;
  readonly ctx: AnnualReportFormatContext;
  readonly theme: AnnualReportTheme;
  readonly privacy: AnnualReportPrivacy;
  readonly scopeLabel?: string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeInlineCss(css: string): string {
  return css.replace(/<\/style/giu, "<\\/style");
}

function buildShareShellCss(): string {
  return `
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    body {
      background: #efe9dc;
      color: #182a40;
      transition: background-color 220ms ease, color 220ms ease;
      overflow-x: hidden;
    }
    body[data-theme="night"] {
      background: #081220;
      color: #f4ece0;
    }
    .ars-ambient {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 0;
      background:
        radial-gradient(640px 420px at 18% 10%, rgba(220, 115, 59, 0.14), transparent 70%),
        radial-gradient(620px 460px at 84% 16%, rgba(43, 96, 150, 0.13), transparent 72%),
        radial-gradient(520px 420px at 50% 96%, rgba(52, 127, 119, 0.11), transparent 72%);
    }
    body[data-theme="night"] .ars-ambient {
      background:
        radial-gradient(680px 460px at 20% 8%, rgba(82, 148, 218, 0.18), transparent 70%),
        radial-gradient(580px 420px at 84% 18%, rgba(240, 202, 114, 0.12), transparent 72%),
        radial-gradient(520px 420px at 50% 95%, rgba(38, 114, 98, 0.16), transparent 74%);
    }

    /* Ceremonial Two-Piece Physical Tear-Ticket Opening Curtain */
    .ars-curtain {
      position: fixed;
      inset: 0;
      z-index: 50;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: rgba(244, 238, 226, 0.94);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      transition: opacity 380ms cubic-bezier(0.22, 1, 0.36, 1), backdrop-filter 380ms ease;
    }
    body[data-theme="night"] .ars-curtain {
      background: rgba(8, 18, 32, 0.92);
    }
    .ars-curtain.is-tearing {
      pointer-events: none;
    }
    .ars-curtain.is-dismissed {
      opacity: 0;
      pointer-events: none;
    }
    .ars-ticket-card {
      position: relative;
      width: 100%;
      max-width: 408px;
      display: flex;
      flex-direction: column;
      text-align: center;
      filter: drop-shadow(0 24px 48px rgba(24, 18, 10, 0.24));
      animation: ars-ticket-in 420ms cubic-bezier(0.22, 1, 0.36, 1) both;
      user-select: none;
      -webkit-user-select: none;
    }
    body[data-theme="night"] .ars-ticket-card {
      filter: drop-shadow(0 28px 56px rgba(0, 0, 0, 0.62));
    }
    .ars-ticket-upper,
    .ars-ticket-lower {
      position: relative;
      background: #f9f3e6;
      background-image:
        linear-gradient(to right, rgba(138, 122, 98, 0.11) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(138, 122, 98, 0.11) 1px, transparent 1px);
      background-size: 20px 20px;
      border: 1px solid rgba(142, 124, 98, 0.34);
      will-change: transform, opacity;
    }
    body[data-theme="night"] .ars-ticket-upper,
    body[data-theme="night"] .ars-ticket-lower {
      background: #10223a;
      background-image:
        linear-gradient(to right, rgba(164, 198, 238, 0.08) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(164, 198, 238, 0.08) 1px, transparent 1px);
      border-color: rgba(148, 188, 230, 0.28);
    }
    .ars-ticket-upper {
      padding: 26px 22px 24px;
      border-bottom: 0;
      border-radius: 28px 28px 0 0;
      transform-origin: 50% 100%;
      z-index: 2;
    }
    .ars-ticket-lower {
      padding: 18px 22px 20px;
      border-top: 0;
      border-radius: 0 0 28px 28px;
      transform-origin: 96% 0%;
      z-index: 3;
      cursor: grab;
      touch-action: none;
    }
    .ars-ticket-lower.is-dragging {
      cursor: grabbing;
    }
    /* Serrated paper teeth exposed along the tear seam */
    .ars-teeth {
      position: absolute;
      left: 10px;
      right: 10px;
      height: 6px;
      pointer-events: none;
      opacity: 0;
      transition: opacity 90ms linear;
    }
    .ars-teeth--upper {
      bottom: -5px;
      background:
        linear-gradient(135deg, #f9f3e6 45%, transparent 45%) 0 0 / 12px 6px repeat-x,
        linear-gradient(225deg, #f9f3e6 45%, transparent 45%) 0 0 / 12px 6px repeat-x;
    }
    .ars-teeth--lower {
      top: -5px;
      background:
        linear-gradient(315deg, #f9f3e6 45%, transparent 45%) 0 0 / 12px 6px repeat-x,
        linear-gradient(45deg, #f9f3e6 45%, transparent 45%) 0 0 / 12px 6px repeat-x;
    }
    body[data-theme="night"] .ars-teeth--upper {
      background:
        linear-gradient(135deg, #10223a 45%, transparent 45%) 0 0 / 12px 6px repeat-x,
        linear-gradient(225deg, #10223a 45%, transparent 45%) 0 0 / 12px 6px repeat-x;
    }
    body[data-theme="night"] .ars-teeth--lower {
      background:
        linear-gradient(315deg, #10223a 45%, transparent 45%) 0 0 / 12px 6px repeat-x,
        linear-gradient(45deg, #10223a 45%, transparent 45%) 0 0 / 12px 6px repeat-x;
    }
    .ars-tear-seam {
      position: relative;
      height: 18px;
      margin: -9px 0;
      z-index: 4;
      display: flex;
      align-items: center;
      pointer-events: none;
    }
    .ars-tear-seam::before,
    .ars-tear-seam::after {
      content: "";
      position: absolute;
      top: 1px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: rgba(244, 238, 226, 0.98);
      border: 1px solid rgba(142, 124, 98, 0.34);
      box-sizing: border-box;
    }
    .ars-tear-seam::before { left: -8px; }
    .ars-tear-seam::after { right: -8px; }
    body[data-theme="night"] .ars-tear-seam::before,
    body[data-theme="night"] .ars-tear-seam::after {
      background: rgba(8, 18, 32, 0.98);
      border-color: rgba(148, 188, 230, 0.28);
    }
    .ars-perf-row {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: calc(100% - 26px);
      margin: 0 auto;
      padding: 0 2px;
    }
    .ars-perf-hole {
      width: 6px;
      height: 3px;
      border-radius: 999px;
      background: rgba(124, 108, 86, 0.42);
      transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease;
    }
    body[data-theme="night"] .ars-perf-hole {
      background: rgba(148, 188, 230, 0.38);
    }
    .ars-perf-hole.is-popped {
      opacity: 0;
      transform: scale(1.75) translateY(4px);
    }
    .ars-tear-sparks {
      position: absolute;
      inset: -14px 8px;
      pointer-events: none;
      overflow: visible;
    }
    .ars-tear-crumb {
      position: absolute;
      top: 50%;
      width: 4px;
      height: 4px;
      border-radius: 1px;
      background: #e9d9b8;
      opacity: 0.9;
      pointer-events: none;
      animation: ars-crumb-pop 440ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    body[data-theme="night"] .ars-tear-crumb {
      background: #f0ca72;
    }
    @keyframes ars-crumb-pop {
      0% { opacity: 0.95; transform: translate3d(0, 0, 0) rotate(0deg) scale(1); }
      100% { opacity: 0; transform: translate3d(var(--cx, 8px), var(--cy, 22px), 0) rotate(var(--cr, 90deg)) scale(0.35); }
    }
    @keyframes ars-ticket-in {
      from { opacity: 0; transform: translateY(16px) scale(0.97); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .ars-ticket-eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.05em;
      color: #2b6096;
      background: rgba(43, 96, 150, 0.11);
      border: 1px solid rgba(43, 96, 150, 0.22);
    }
    body[data-theme="night"] .ars-ticket-eyebrow {
      color: #f2cc72;
      background: rgba(242, 204, 114, 0.12);
      border-color: rgba(242, 204, 114, 0.28);
    }
    .ars-ticket-title {
      margin: 14px 0 18px;
      font-size: 24px;
      font-weight: 900;
      line-height: 1.2;
      letter-spacing: -0.02em;
    }
    .ars-ticket-stub {
      position: relative;
      margin: 0;
      padding: 18px 16px;
      background: #fffcf4;
      border: 2px solid #2b6096;
      border-radius: 18px;
      color: #182a40;
      box-shadow: 0 8px 20px -10px rgba(24, 42, 64, 0.24);
    }
    body[data-theme="night"] .ars-ticket-stub {
      border-color: #f0ca72;
      background: #fbf3e3;
    }
    .ars-ticket-stub__hero {
      font-size: 26px;
      font-weight: 900;
      letter-spacing: -0.025em;
      font-variant-numeric: tabular-nums;
      color: #162b44;
    }
    .ars-ticket-stub__meta {
      margin-top: 4px;
      font-size: 12.5px;
      font-weight: 700;
      color: #5b5246;
      font-variant-numeric: tabular-nums;
    }
    .ars-ticket-stub__badge {
      display: inline-block;
      margin-top: 10px;
      padding: 3px 10px;
      border-radius: 8px;
      font-size: 12px;
      font-weight: 900;
      color: #b8372c;
      border: 1.5px solid rgba(184, 55, 44, 0.56);
      background: rgba(184, 55, 44, 0.06);
      transform: rotate(-1.5deg);
    }
    .ars-ticket-train-wrap {
      margin-top: 12px;
      overflow: hidden;
      border-radius: 10px;
      border: 1px solid rgba(24, 42, 64, 0.12);
    }
    .ars-ticket-train-img {
      display: block;
      width: 100%;
      aspect-ratio: 3 / 1;
      height: auto;
      object-fit: cover;
    }
    .ars-ticket-postmark {
      position: absolute;
      top: 6px;
      right: 8px;
      width: 68px;
      height: auto;
      opacity: 0.78;
      transform: rotate(-7deg);
      pointer-events: none;
      user-select: none;
    }
    /* Tactile slide-to-tear + tap-to-tear track */
    .ars-tear-track {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 50px;
      padding: 4px;
      border-radius: 999px;
      background: rgba(43, 96, 150, 0.1);
      border: 1px solid rgba(43, 96, 150, 0.22);
      box-shadow: inset 0 1px 3px rgba(24, 42, 64, 0.08);
      overflow: hidden;
      cursor: grab;
      touch-action: none;
    }
    body[data-theme="night"] .ars-tear-track {
      background: rgba(240, 202, 114, 0.1);
      border-color: rgba(240, 202, 114, 0.26);
      box-shadow: inset 0 1px 4px rgba(0, 0, 0, 0.32);
    }
    .ars-tear-track:active {
      cursor: grabbing;
    }
    .ars-tear-fill {
      position: absolute;
      inset: 0;
      background: linear-gradient(90deg, rgba(43, 96, 150, 0.22), rgba(43, 96, 150, 0.08));
      transform-origin: left center;
      transform: scaleX(0);
      pointer-events: none;
    }
    body[data-theme="night"] .ars-tear-fill {
      background: linear-gradient(90deg, rgba(240, 202, 114, 0.26), rgba(240, 202, 114, 0.08));
    }
    .ars-tear-label {
      position: relative;
      z-index: 1;
      padding-left: 34px;
      font-size: 13.5px;
      font-weight: 800;
      letter-spacing: 0.01em;
      color: #214a74;
      background: linear-gradient(90deg, #214a74 0%, #214a74 36%, #6a9fd4 50%, #214a74 64%, #214a74 100%);
      background-size: 240% 100%;
      -webkit-background-clip: text;
      background-clip: text;
      -webkit-text-fill-color: transparent;
      animation: ars-shimmer 2.8s linear infinite;
      pointer-events: none;
      transition: opacity 120ms ease;
    }
    body[data-theme="night"] .ars-tear-label {
      color: #f0ca72;
      background: linear-gradient(90deg, #d8b462 0%, #d8b462 36%, #fff4cf 50%, #d8b462 64%, #d8b462 100%);
      background-size: 240% 100%;
      -webkit-background-clip: text;
      background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    @keyframes ars-shimmer {
      0% { background-position: 120% 0; }
      100% { background-position: -120% 0; }
    }
    .ars-tear-thumb {
      position: absolute;
      left: 4px;
      top: 4px;
      z-index: 2;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 44px;
      height: 40px;
      border: 0;
      border-radius: 999px;
      background: #2b6096;
      color: #fffdf8;
      box-shadow: 0 6px 16px -4px rgba(43, 96, 150, 0.55);
      cursor: grab;
      padding: 0;
      will-change: transform;
      transition: box-shadow 140ms ease, filter 140ms ease;
    }
    body[data-theme="night"] .ars-tear-thumb {
      background: #f0ca72;
      color: #162438;
      box-shadow: 0 6px 18px -4px rgba(240, 202, 114, 0.5);
    }
    .ars-tear-thumb:hover {
      filter: brightness(1.06);
    }
    .ars-tear-thumb:active {
      cursor: grabbing;
    }
    .ars-tear-hint {
      margin-top: 9px;
      font-size: 11.5px;
      font-weight: 600;
      color: rgba(91, 82, 70, 0.72);
    }
    body[data-theme="night"] .ars-tear-hint {
      color: rgba(182, 206, 232, 0.62);
    }
    @media (prefers-reduced-motion: reduce) {
      .ars-tear-label {
        animation: none;
        -webkit-text-fill-color: currentColor;
      }
      .ars-ticket-card {
        animation: none;
      }
    }

    /* Main Showcase Shell */
    .ars-main {
      position: relative;
      z-index: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 14px;
      max-width: 960px;
      margin: 0 auto;
      padding: 18px 14px 44px;
    }

    /* PickUI-inspired Segmented Top Bar */
    .ars-topbar {
      position: sticky;
      top: 12px;
      z-index: 20;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 5px 6px;
      background: rgba(255, 252, 245, 0.86);
      border: 1px solid rgba(138, 122, 98, 0.24);
      border-radius: 999px;
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      box-shadow: 0 8px 24px -8px rgba(24, 18, 10, 0.16);
    }
    body[data-theme="night"] .ars-topbar {
      background: rgba(16, 32, 54, 0.86);
      border-color: rgba(148, 188, 230, 0.24);
      box-shadow: 0 10px 28px -8px rgba(0, 0, 0, 0.46);
    }
    .ars-seg {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      background: rgba(138, 122, 98, 0.12);
      border-radius: 999px;
    }
    body[data-theme="night"] .ars-seg {
      background: rgba(255, 255, 255, 0.08);
    }
    .ars-seg__btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: #5c5246;
      font: inherit;
      font-size: 12px;
      font-weight: 700;
      padding: 5px 12px;
      border-radius: 999px;
      cursor: pointer;
      transition: background-color 150ms ease, color 150ms ease, box-shadow 150ms ease, transform 100ms ease;
    }
    body[data-theme="night"] .ars-seg__btn {
      color: #a8bfd8;
    }
    .ars-seg__btn[aria-pressed="true"] {
      color: #162b44;
      background: #ffffff;
      box-shadow: 0 1px 3px rgba(20, 14, 8, 0.14);
    }
    body[data-theme="night"] .ars-seg__btn[aria-pressed="true"] {
      color: #0e1e34;
      background: #f0ca72;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.32);
    }
    .ars-seg__btn:active { transform: scale(0.97); }
    .ars-scope-chip {
      font-size: 11.5px;
      font-weight: 700;
      padding: 4px 10px;
      border-radius: 999px;
      color: #5d5346;
      background: rgba(138, 122, 98, 0.1);
    }
    body[data-theme="night"] .ars-scope-chip {
      color: #b4cbe4;
      background: rgba(148, 188, 230, 0.12);
    }

    /* Story Deck Mode */
    .ars-deck-wrap {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 14px;
      width: 100%;
    }
    .ars-nav {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 40px;
      height: 40px;
      flex: none;
      border-radius: 50%;
      border: 1px solid rgba(138, 122, 98, 0.28);
      background: rgba(255, 252, 245, 0.92);
      color: #182a40;
      cursor: pointer;
      box-shadow: 0 6px 18px -6px rgba(24, 18, 10, 0.18);
      transition: transform 120ms ease, opacity 140ms ease, background-color 140ms ease;
    }
    body[data-theme="night"] .ars-nav {
      background: rgba(18, 36, 60, 0.92);
      border-color: rgba(148, 188, 230, 0.28);
      color: #f4ece0;
    }
    .ars-nav:hover:not(:disabled) { transform: scale(1.06); }
    .ars-nav:active:not(:disabled) { transform: scale(0.95); }
    .ars-nav:disabled { opacity: 0.3; cursor: default; }

    .ars-pages {
      width: 100%;
      max-width: 468px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 20px;
    }
    .ars-slide {
      width: 100%;
      display: none;
      animation: ars-slide-in 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    .ars-slide.is-active { display: block; }
    body[data-mode="scroll"] .ars-nav,
    body[data-mode="scroll"] .ars-pager { display: none; }
    body[data-mode="scroll"] .ars-slide {
      display: block;
      animation: none;
    }
    @keyframes ars-slide-in {
      from { opacity: 0; transform: translateY(8px) scale(0.992); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .ars-slide .ar-paper-frame {
      width: 100%;
      max-width: 468px;
      max-height: none;
      overflow: hidden;
      margin: 0 auto;
    }
    .ars-slide .ar-shell {
      width: 100%;
      max-width: none;
      max-height: none;
      padding: 0;
      margin: 0;
      gap: 0;
    }

    /* Pager Dots */
    .ars-pager {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 14px;
      border-radius: 999px;
      background: rgba(255, 252, 245, 0.86);
      border: 1px solid rgba(138, 122, 98, 0.24);
      box-shadow: 0 6px 18px -6px rgba(24, 18, 10, 0.14);
    }
    body[data-theme="night"] .ars-pager {
      background: rgba(16, 32, 54, 0.88);
      border-color: rgba(148, 188, 230, 0.24);
    }
    .ars-dot {
      width: 8px;
      height: 8px;
      padding: 0;
      border: 0;
      border-radius: 999px;
      background: rgba(138, 122, 98, 0.34);
      cursor: pointer;
      transition: width 180ms cubic-bezier(0.22, 1, 0.36, 1), background-color 150ms ease;
    }
    body[data-theme="night"] .ars-dot { background: rgba(164, 198, 238, 0.3); }
    .ars-dot.is-active {
      width: 22px;
      background: #dc7038;
    }
    body[data-theme="night"] .ars-dot.is-active { background: #f0ca72; }
    .ars-pager__count {
      margin-left: 4px;
      font-size: 11.5px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: #655b4e;
    }
    body[data-theme="night"] .ars-pager__count { color: #a8bfd8; }

    /* Heatmap floating tooltip */
    .ars-tip {
      position: fixed;
      z-index: 50;
      pointer-events: none;
      padding: 6px 10px;
      border-radius: 9px;
      font-size: 11.5px;
      font-weight: 700;
      color: #fffdf8;
      background: rgba(20, 34, 52, 0.94);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.28);
      opacity: 0;
      transform: translate(-50%, -100%) translateY(-8px);
      transition: opacity 120ms ease;
      white-space: nowrap;
    }
    .ars-tip.is-visible { opacity: 1; }

    /* Viral CTA Footer */
    .ars-cta-footer {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
      margin-top: 8px;
      text-align: center;
    }
    .ars-cta-btn {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 10px 18px;
      border-radius: 999px;
      text-decoration: none;
      font-size: 13px;
      font-weight: 800;
      color: #fffdf8;
      background: #1d3552;
      box-shadow: 0 10px 26px -10px rgba(24, 42, 64, 0.5);
      transition: transform 120ms ease, filter 140ms ease;
    }
    body[data-theme="night"] .ars-cta-btn {
      color: #122238;
      background: #f0ca72;
    }
    .ars-cta-btn:hover { transform: translateY(-1px); filter: brightness(1.06); }
    .ars-cta-sub {
      font-size: 11.5px;
      color: #6b6154;
    }
    body[data-theme="night"] .ars-cta-sub { color: #90a9c6; }

    @media (max-width: 560px) {
      .ars-main { padding: 12px 8px 36px; }
      .ars-deck-wrap { gap: 4px; }
      .ars-nav { width: 32px; height: 32px; }
    }
    @media (pointer: coarse) {
      .ars-nav {
        position: relative;
      }
      .ars-nav::after {
        content: "";
        position: absolute;
        left: 50%;
        top: 50%;
        width: 44px;
        height: 44px;
        transform: translate(-50%, -50%);
      }
      .ars-pager {
        gap: 10px;
      }
      .ars-dot {
        position: relative;
      }
      .ars-dot::after {
        content: "";
        position: absolute;
        left: -5px;
        right: -5px;
        top: 50%;
        height: 44px;
        transform: translateY(-50%);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .ars-curtain, .ars-ticket-card, .ars-ticket-upper, .ars-ticket-lower, .ars-tear-beam, .ars-slide, .ars-dot { animation: none; transition: none; }
    }
  `;
}

function buildShareRuntimeScript(totalPages: number): string {
  return `
(function(){
  var total = ${totalPages};
  var idx = 0;
  var body = document.body;
  var slides = Array.prototype.slice.call(document.querySelectorAll('.ars-slide'));
  var dots = Array.prototype.slice.call(document.querySelectorAll('.ars-dot'));
  var countEl = document.querySelector('.ars-pager__count');
  var prevBtn = document.querySelector('[data-ars-nav="prev"]');
  var nextBtn = document.querySelector('[data-ars-nav="next"]');
  var curtain = document.getElementById('ars-curtain');
  var shells = Array.prototype.slice.call(document.querySelectorAll('.ar-shell'));
  var tip = document.getElementById('ars-tip');

  function syncSlide() {
    for (var i = 0; i < slides.length; i++) {
      slides[i].classList.toggle('is-active', i === idx);
    }
    for (var j = 0; j < dots.length; j++) {
      var active = j === idx;
      dots[j].classList.toggle('is-active', active);
      dots[j].setAttribute('aria-selected', active ? 'true' : 'false');
    }
    if (countEl) countEl.textContent = (idx + 1) + ' / ' + total;
    if (prevBtn) prevBtn.disabled = idx <= 0;
    if (nextBtn) nextBtn.disabled = idx >= total - 1;
  }

  function go(next) {
    if (next < 0 || next >= total || next === idx) return;
    idx = next;
    syncSlide();
  }

  if (curtain) {
    var upper = curtain.querySelector('.ars-ticket-upper');
    var lower = curtain.querySelector('.ars-ticket-lower');
    var track = curtain.querySelector('[data-ars-tear-track]');
    var thumb = curtain.querySelector('[data-ars-open]');
    var fillEl = curtain.querySelector('.ars-tear-fill');
    var labelEl = curtain.querySelector('.ars-tear-label');
    var teethUpper = curtain.querySelector('.ars-teeth--upper');
    var teethLower = curtain.querySelector('.ars-teeth--lower');
    var sparksEl = curtain.querySelector('.ars-tear-sparks');
    var holes = Array.prototype.slice.call(curtain.querySelectorAll('.ars-perf-hole'));
    var reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    var progress = 0;
    var velocity = 0;
    var dragY = 0;
    var dragging = false;
    var activePointerId = null;
    var startX = 0, startY = 0, startProgress = 0, maxTravel = 260, movedDist = 0;
    var samples = [];
    var rafId = 0;
    var torn = false;
    var poppedCount = 0;
    var lastSoundAt = 0;
    var audioCtx = null;

    function playRipSound(kind) {
      if (reducedMotion) return;
      var now = performance.now();
      if (kind === 'tick' && now - lastSoundAt < 28) return;
      lastSoundAt = now;
      try {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        if (!audioCtx) audioCtx = new AC();
        if (audioCtx.state === 'suspended') audioCtx.resume();
        var dur = kind === 'snap' ? 0.085 : 0.024;
        var len = Math.max(1, Math.floor(audioCtx.sampleRate * dur));
        var buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
        var ch = buf.getChannelData(0);
        for (var i = 0; i < len; i++) {
          var env = Math.pow(1 - i / len, kind === 'snap' ? 1.8 : 2.2);
          ch[i] = (Math.random() * 2 - 1) * env;
        }
        var src = audioCtx.createBufferSource();
        src.buffer = buf;
        var filt = audioCtx.createBiquadFilter();
        filt.type = 'bandpass';
        filt.frequency.value = kind === 'snap' ? 1450 : 2100 + Math.random() * 700;
        filt.Q.value = kind === 'snap' ? 1.1 : 1.6;
        var gain = audioCtx.createGain();
        gain.gain.value = kind === 'snap' ? 0.095 : 0.045;
        src.connect(filt);
        filt.connect(gain);
        gain.connect(audioCtx.destination);
        src.start();
      } catch (err) {}
    }

    function buzz(ms) {
      try { if (navigator.vibrate) navigator.vibrate(ms); } catch (err) {}
    }

    function spawnCrumb(ratio) {
      if (!sparksEl || reducedMotion) return;
      var dot = document.createElement('span');
      dot.className = 'ars-tear-crumb';
      dot.style.left = Math.round(ratio * 100) + '%';
      dot.style.setProperty('--cx', Math.round((Math.random() - 0.35) * 26) + 'px');
      dot.style.setProperty('--cy', Math.round(12 + Math.random() * 26) + 'px');
      dot.style.setProperty('--cr', Math.round((Math.random() - 0.5) * 220) + 'deg');
      sparksEl.appendChild(dot);
      window.setTimeout(function(){ if (dot.parentNode) dot.remove(); }, 460);
    }

    function renderProgress(p, extraY) {
      var clamped = Math.max(0, Math.min(1, p));
      var ey = Math.max(0, Math.min(44, extraY || 0));
      var travel = track ? Math.max(120, track.clientWidth - 52) : 260;
      if (thumb) {
        thumb.style.transform = 'translate3d(' + (clamped * travel).toFixed(2) + 'px, 0, 0)' + (dragging ? ' scale(0.96)' : '');
      }
      if (fillEl) fillEl.style.transform = 'scaleX(' + clamped.toFixed(4) + ')';
      if (labelEl) labelEl.style.opacity = String(Math.max(0, 1 - clamped * 2.1));

      var teethAlpha = Math.min(1, clamped * 3.4);
      if (teethUpper) teethUpper.style.opacity = String(teethAlpha);
      if (teethLower) teethLower.style.opacity = String(teethAlpha);

      var peelAngle = -(clamped * 10.5 + ey * 0.08);
      var peelY = clamped * 6 + ey * 0.24;
      var peelX = clamped * 6;
      if (lower) {
        lower.style.transform = 'translate3d(' + peelX.toFixed(2) + 'px, ' + peelY.toFixed(2) + 'px, 0) rotate(' + peelAngle.toFixed(2) + 'deg)';
      }
      if (upper) {
        upper.style.transform = 'translate3d(' + (-clamped * 2).toFixed(2) + 'px, ' + (-clamped * 4).toFixed(2) + 'px, 0) rotate(' + (clamped * 1.1).toFixed(2) + 'deg)';
      }

      var nextPop = Math.floor(clamped * holes.length + 0.001);
      if (nextPop > poppedCount) {
        for (var i = poppedCount; i < nextPop; i++) {
          if (holes[i]) holes[i].classList.add('is-popped');
          if (i % 2 === 0) spawnCrumb((i + 0.5) / holes.length);
        }
        playRipSound('tick');
        buzz(4);
      } else if (nextPop < poppedCount) {
        for (var j = nextPop; j < poppedCount; j++) {
          if (holes[j]) holes[j].classList.remove('is-popped');
        }
      }
      poppedCount = nextPop;
    }

    function cancelSpring() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function springBack() {
      cancelSpring();
      var lastTs = performance.now();
      var stiffness = 340;
      var damping = 24;
      function step(now) {
        var dt = Math.min(0.032, Math.max(0.004, (now - lastTs) / 1000));
        lastTs = now;
        var force = -stiffness * progress - damping * velocity;
        velocity += force * dt;
        progress += velocity * dt;
        dragY *= Math.pow(0.06, dt);
        if (progress < 0) {
          progress = 0;
          velocity = 0;
        }
        renderProgress(progress, dragY);
        if (Math.abs(progress) < 0.002 && Math.abs(velocity) < 0.01) {
          progress = 0;
          velocity = 0;
          dragY = 0;
          renderProgress(0, 0);
          rafId = 0;
          return;
        }
        rafId = requestAnimationFrame(step);
      }
      rafId = requestAnimationFrame(step);
    }

    function launchDetachment(releaseVel) {
      curtain.classList.add('is-tearing');
      playRipSound('snap');
      buzz(14);
      holes.forEach(function(h){ h.classList.add('is-popped'); });
      spawnCrumb(0.88);
      spawnCrumb(0.95);

      var startTs = performance.now();
      var baseX = 6, baseY = 6 + dragY * 0.24, baseRot = -(10.5 + dragY * 0.08);
      var vx = 52 + Math.max(0, releaseVel) * 38;
      var vy = 115 + Math.max(0, releaseVel) * 32;
      var gravity = 980;
      var vRot = -(20 + Math.max(0, releaseVel) * 14);
      var dismissed = false;

      function fly(now) {
        var t = (now - startTs) / 1000;
        var lx = baseX + vx * t;
        var ly = baseY + vy * t + 0.5 * gravity * t * t;
        var lrot = baseRot + vRot * t;
        var lOp = Math.max(0, 1 - Math.max(0, t - 0.14) / 0.38);
        if (lower) {
          lower.style.transform = 'translate3d(' + lx.toFixed(1) + 'px, ' + ly.toFixed(1) + 'px, 0) rotate(' + lrot.toFixed(1) + 'deg)';
          lower.style.opacity = String(lOp.toFixed(3));
        }
        var ut = Math.max(0, t - 0.06);
        var uEase = 1 - Math.pow(1 - Math.min(1, ut / 0.44), 3);
        if (upper) {
          upper.style.transform = 'translate3d(' + (-2 - uEase * 10).toFixed(1) + 'px, ' + (-4 - uEase * 82).toFixed(1) + 'px, 0) rotate(' + (1.1 + uEase * 2.0).toFixed(2) + 'deg) scale(' + (1 - uEase * 0.04).toFixed(4) + ')';
          upper.style.opacity = String(Math.max(0, 1 - uEase * 1.15).toFixed(3));
        }
        if (!dismissed && t >= 0.22) {
          dismissed = true;
          curtain.classList.add('is-dismissed');
        }
        if (t < 0.62) {
          rafId = requestAnimationFrame(fly);
        } else {
          if (curtain.parentNode) curtain.remove();
          rafId = 0;
        }
      }
      rafId = requestAnimationFrame(fly);
    }

    function completeTear(initialVel) {
      if (torn) return;
      torn = true;
      cancelSpring();
      curtain.classList.add('is-tearing');
      if (reducedMotion) {
        curtain.classList.add('is-dismissed');
        window.setTimeout(function(){ if (curtain.parentNode) curtain.remove(); }, 140);
        return;
      }
      if (progress >= 0.96) {
        renderProgress(1, dragY);
        launchDetachment(initialVel || 1.2);
        return;
      }
      var p0 = progress;
      var dur = Math.max(120, Math.min(340, Math.round((1 - p0) * 340)));
      var t0 = performance.now();
      function unzip(now) {
        var u = Math.min(1, (now - t0) / dur);
        var eased = u * u * (2.2 - 1.2 * u);
        progress = p0 + (1 - p0) * eased;
        renderProgress(progress, dragY);
        if (u < 1) {
          rafId = requestAnimationFrame(unzip);
        } else {
          progress = 1;
          renderProgress(1, dragY);
          launchDetachment(Math.max(initialVel || 0, 1.4));
        }
      }
      rafId = requestAnimationFrame(unzip);
    }

    function computeVelocity() {
      if (samples.length < 2) return 0;
      var last = samples[samples.length - 1];
      var first = samples[0];
      var dt = (last.t - first.t) / 1000;
      return dt > 0.004 ? (last.p - first.p) / dt : 0;
    }

    function onPointerDown(ev) {
      if (torn) return;
      if (ev.button !== undefined && ev.button !== 0) return;
      cancelSpring();
      dragging = true;
      activePointerId = ev.pointerId;
      startX = ev.clientX;
      startY = ev.clientY;
      startProgress = progress;
      movedDist = 0;
      maxTravel = track ? Math.max(140, track.clientWidth - 52) : 260;
      samples = [{ t: performance.now(), p: progress }];
      if (lower) {
        lower.classList.add('is-dragging');
        if (lower.setPointerCapture) {
          try { lower.setPointerCapture(ev.pointerId); } catch (err) {}
        }
      }
      renderProgress(progress, dragY);
    }

    function onPointerMove(ev) {
      if (!dragging || torn || ev.pointerId !== activePointerId) return;
      var dx = ev.clientX - startX;
      var dy = ev.clientY - startY;
      movedDist = Math.max(movedDist, Math.hypot(dx, dy));
      var effectiveDx = dx + Math.max(0, dy) * 0.45;
      var raw = startProgress + effectiveDx / maxTravel;
      if (raw < 0) {
        raw = (raw * 0.18) / (1 + Math.abs(raw));
      }
      progress = Math.max(0, Math.min(1, raw));
      dragY = Math.max(0, dy);
      var now = performance.now();
      samples.push({ t: now, p: progress });
      while (samples.length > 2 && now - samples[0].t > 90) samples.shift();
      renderProgress(progress, dragY);
      if (progress >= 0.985) {
        dragging = false;
        if (lower) lower.classList.remove('is-dragging');
        completeTear(Math.max(1.5, computeVelocity()));
      }
    }

    function onPointerUp(ev) {
      if (!dragging || torn || ev.pointerId !== activePointerId) return;
      dragging = false;
      activePointerId = null;
      if (lower) lower.classList.remove('is-dragging');
      if (movedDist < 7) {
        completeTear(1.3);
        return;
      }
      var v = computeVelocity();
      var projected = progress + v * 0.16;
      if (progress >= 0.54 || projected >= 0.68) {
        completeTear(v);
      } else {
        velocity = v;
        springBack();
      }
    }

    if (lower) {
      lower.addEventListener('pointerdown', onPointerDown);
      lower.addEventListener('pointermove', onPointerMove);
      lower.addEventListener('pointerup', onPointerUp);
      lower.addEventListener('pointercancel', onPointerUp);
    }
    if (thumb) {
      thumb.addEventListener('click', function(ev){
        if (ev.detail === 0 || !dragging) completeTear(1.3);
      });
    }
    curtain.addEventListener('click', function(ev){
      if (ev.target === curtain) completeTear(1.2);
    });
  }

  if (prevBtn) prevBtn.addEventListener('click', function(){ go(idx - 1); });
  if (nextBtn) nextBtn.addEventListener('click', function(){ go(idx + 1); });
  dots.forEach(function(dot, i){ dot.addEventListener('click', function(){ go(i); }); });

  document.addEventListener('keydown', function(ev){
    if (curtain && !curtain.classList.contains('is-dismissed')) {
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Escape') {
        ev.preventDefault();
        var btn = curtain.querySelector('[data-ars-open]');
        if (btn) btn.click();
      }
      return;
    }
    if (body.getAttribute('data-mode') !== 'story') return;
    if (ev.key === 'ArrowRight') go(idx + 1);
    else if (ev.key === 'ArrowLeft') go(idx - 1);
  });

  // Mobile horizontal swipe for story mode
  var startX = 0, startY = 0;
  document.addEventListener('touchstart', function(ev){
    if (!ev.touches || ev.touches.length !== 1) return;
    startX = ev.touches[0].clientX;
    startY = ev.touches[0].clientY;
  }, { passive: true });
  document.addEventListener('touchend', function(ev){
    if (body.getAttribute('data-mode') !== 'story') return;
    if (!ev.changedTouches || ev.changedTouches.length !== 1) return;
    var dx = ev.changedTouches[0].clientX - startX;
    var dy = ev.changedTouches[0].clientY - startY;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      if (dx < 0) go(idx + 1);
      else go(idx - 1);
    }
  }, { passive: true });

  // Mode switch (story <-> scroll)
  document.querySelectorAll('[data-ars-mode]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var mode = btn.getAttribute('data-ars-mode');
      body.setAttribute('data-mode', mode);
      document.querySelectorAll('[data-ars-mode]').forEach(function(b){
        b.setAttribute('aria-pressed', b.getAttribute('data-ars-mode') === mode ? 'true' : 'false');
      });
    });
  });

  // Visitor skin switch (day <-> night)
  document.querySelectorAll('[data-ars-theme]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var nextTheme = btn.getAttribute('data-ars-theme');
      body.setAttribute('data-theme', nextTheme);
      shells.forEach(function(s){ s.setAttribute('data-ar-theme', nextTheme); });
      document.querySelectorAll('[data-ars-theme]').forEach(function(b){
        b.setAttribute('aria-pressed', b.getAttribute('data-ars-theme') === nextTheme ? 'true' : 'false');
      });
    });
  });

  // Interactive 365-day heatmap cell tooltips
  if (tip) {
    var cells = document.querySelectorAll('.ar-heatmap svg rect title');
    cells.forEach(function(titleNode){
      var rect = titleNode.parentNode;
      if (!rect) return;
      var text = titleNode.textContent || '';
      if (!text) return;
      rect.setAttribute('data-tip', text);
      rect.style.cursor = 'pointer';
      titleNode.remove();
      rect.addEventListener('mouseenter', function(ev){
        tip.textContent = text;
        tip.style.left = ev.clientX + 'px';
        tip.style.top = ev.clientY + 'px';
        tip.classList.add('is-visible');
      });
      rect.addEventListener('mousemove', function(ev){
        tip.style.left = ev.clientX + 'px';
        tip.style.top = ev.clientY + 'px';
      });
      rect.addEventListener('mouseleave', function(){
        tip.classList.remove('is-visible');
      });
      rect.addEventListener('click', function(ev){
        tip.textContent = text;
        tip.style.left = ev.clientX + 'px';
        tip.style.top = ev.clientY + 'px';
        tip.classList.add('is-visible');
        window.setTimeout(function(){ tip.classList.remove('is-visible'); }, 2200);
      });
    });
  }

  syncSlide();
})();
`;
}

/**
 * Generates a self-contained, zero-network interactive HTML document representing the complete
 * Annual Journal, ready to register as a persistent `web` Artifact and publish on `*.chost.page`.
 */
export function buildAnnualReportShareHtml(options: BuildAnnualShareHtmlOptions): string {
  const { document, report, classification, ctx, theme, privacy, scopeLabel } = options;
  const zh = ctx.locale.toLowerCase().startsWith("zh");
  const pages = buildAnnualPagePlan(report, classification);
  const title = resolveJournalTitle(report, classification, ctx.messages);
  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    ctx,
  );
  const hero = formatHeroVolume(report, classification, ctx);
  const showUsd = canDisplayUsd(classification, privacy);
  const metaSummary = [
    hero.secondary,
    showUsd && report.totals.costUsd > 0 ? formatAnnualUsd(report.totals.costUsd) : null,
    zh
      ? `${formatAnnualInteger(report.streaks.activeDays, ctx.locale)} 天活跃`
      : `${formatAnnualInteger(report.streaks.activeDays, ctx.locale)} active days`,
  ]
    .filter((item): item is string => Boolean(item))
    .join(" · ");

  // Render every scrapbook page in the story plan to static HTML strings.
  const slideHtmlList = pages.map((pageId, index) => {
    const pageEl = renderAnnualReportStoryPage(document, pageId, {
      report,
      classification,
      ctx,
      theme,
      privacy,
      pageNumber: index + 1,
      totalPages: Math.max(1, pages.length),
    });
    const shell = document.createElement("div");
    shell.className = "ar-shell is-story";
    shell.setAttribute("data-ar-theme", theme);
    const frame = document.createElement("div");
    frame.className = "ar-paper-frame ar-paper-frame--story";
    frame.append(pageEl);
    shell.append(frame);
    return `<div class="ars-slide${index === 0 ? " is-active" : ""}" data-ars-page="${escapeHtml(pageId)}">${shell.outerHTML}</div>`;
  });

  const dotsHtml = pages
    .map(
      (_pid, idx) =>
        `<button type="button" class="ars-dot${idx === 0 ? " is-active" : ""}" aria-label="${idx + 1} / ${pages.length}" aria-selected="${idx === 0 ? "true" : "false"}"></button>`,
    )
    .join("");

  const fullTitle = `${title} · CodexHost`;
  const ogDesc = `${hero.primary} · ${metaSummary} · ${archetype.title}`;
  const modeStoryLabel = zh ? "翻页故事" : "Story";
  const modeScrollLabel = zh ? "长卷一览" : "Scroll All";
  const openBtnLabel = zh
    ? `右滑撕票 · 翻开 ${report.year} 手账`
    : `Slide to tear · ${report.year} Journal`;
  const tearHintLabel = zh
    ? "向右拖动撕开，或轻点直接开启"
    : "Drag right along perforation, or tap to open";
  const perfHolesHtml = Array.from(
    { length: 22 },
    () => '<span class="ars-perf-hole"></span>',
  ).join("");
  const tearThumbSvg = `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 10h10"/><path d="m11 6 4 4-4 4"/></svg>`;
  const eyebrowLabel = zh
    ? `${report.year} 算力号专列 · 登车检票`
    : `${report.year} Compute Express`;
  const ctaBtnText = zh
    ? "用 CodexHost 生成我的年度手账"
    : "Generate my Annual Journal with CodexHost";
  const ctaSubText = zh
    ? "开源免费 · 支持多 Agent 聚合统计"
    : "Open-source · Multi-Agent usage & orchestration journal";
  const githubIconSvg = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" style="flex:none;display:block"><path fill="currentColor" d="${RECEIPT_GITHUB_OCTOCAT_PATH}"/></svg>`;
  const chevronLeftSvg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>`;
  const chevronRightSvg = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>`;

  const safeReportCss = safeInlineCss(annualReportCss);
  const safeShellCss = safeInlineCss(buildShareShellCss());

  return `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escapeHtml(fullTitle)}</title>
  <meta name="description" content="${escapeHtml(ogDesc)}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtml(fullTitle)}">
  <meta property="og:description" content="${escapeHtml(ogDesc)}">
  <style>${safeReportCss}\n${safeShellCss}</style>
</head>
<body data-theme="${theme}" data-mode="story">
  <div class="ars-ambient" aria-hidden="true"></div>

  <div class="ars-curtain" id="ars-curtain" role="dialog" aria-label="${escapeHtml(fullTitle)}">
    <div class="ars-ticket-card">
      <div class="ars-ticket-upper">
        <span class="ars-ticket-eyebrow">${escapeHtml(eyebrowLabel)}</span>
        <h1 class="ars-ticket-title">${escapeHtml(title)}</h1>
        <div class="ars-ticket-stub">
          ${OTTO_POSTMARK_DAY_URI ? `<img class="ars-ticket-postmark" src="${OTTO_POSTMARK_DAY_URI}" alt="" width="380" height="240" aria-hidden="true" draggable="false">` : ""}
          <div class="ars-ticket-stub__hero">${escapeHtml(hero.primary)}</div>
          <div class="ars-ticket-stub__meta">${escapeHtml(metaSummary)}</div>
          <div class="ars-ticket-stub__badge">${escapeHtml(archetype.title)}</div>
          <div class="ars-ticket-train-wrap">
            <img class="ars-ticket-train-img" src="${theme === "night" ? OTTO_TRAIN_NIGHT_URI : OTTO_TRAIN_DAY_URI}" alt="" width="639" height="213" aria-hidden="true" draggable="false">
          </div>
        </div>
        <div class="ars-teeth ars-teeth--upper" aria-hidden="true"></div>
      </div>
      <div class="ars-tear-seam" aria-hidden="true">
        <div class="ars-perf-row">${perfHolesHtml}</div>
        <div class="ars-tear-sparks"></div>
      </div>
      <div class="ars-ticket-lower">
        <div class="ars-teeth ars-teeth--lower" aria-hidden="true"></div>
        <div class="ars-tear-track" data-ars-tear-track="true">
          <div class="ars-tear-fill" aria-hidden="true"></div>
          <button type="button" class="ars-tear-thumb" data-ars-open="true" aria-label="${escapeHtml(openBtnLabel)}">${tearThumbSvg}</button>
          <span class="ars-tear-label">${escapeHtml(openBtnLabel)}</span>
        </div>
        <div class="ars-tear-hint">${escapeHtml(tearHintLabel)}</div>
      </div>
    </div>
  </div>

  <main class="ars-main">
    <nav class="ars-topbar" aria-label="${escapeHtml(fullTitle)}">
      <div class="ars-seg" role="group">
        <button type="button" class="ars-seg__btn" data-ars-mode="story" aria-pressed="true">${escapeHtml(modeStoryLabel)}</button>
        <button type="button" class="ars-seg__btn" data-ars-mode="scroll" aria-pressed="false">${escapeHtml(modeScrollLabel)}</button>
      </div>
      <div class="ars-seg" role="group">
        <button type="button" class="ars-seg__btn" data-ars-theme="day" aria-pressed="${theme === "day" ? "true" : "false"}">${escapeHtml(ctx.messages.themeDay)}</button>
        <button type="button" class="ars-seg__btn" data-ars-theme="night" aria-pressed="${theme === "night" ? "true" : "false"}">${escapeHtml(ctx.messages.themeNight)}</button>
      </div>
      ${scopeLabel ? `<span class="ars-scope-chip">${escapeHtml(scopeLabel)}</span>` : ""}
    </nav>

    <div class="ars-deck-wrap">
      <button type="button" class="ars-nav" data-ars-nav="prev" aria-label="${escapeHtml(ctx.messages.prevPage)}">${chevronLeftSvg}</button>
      <div class="ars-pages">${slideHtmlList.join("\n")}</div>
      <button type="button" class="ars-nav" data-ars-nav="next" aria-label="${escapeHtml(ctx.messages.nextPage)}">${chevronRightSvg}</button>
    </div>

    ${
      pages.length > 1
        ? `<div class="ars-pager" role="tablist">${dotsHtml}<span class="ars-pager__count">1 / ${pages.length}</span></div>`
        : ""
    }

    <footer class="ars-cta-footer">
      <a class="ars-cta-btn" href="${RECEIPT_GITHUB_URL}" target="_blank" rel="noopener noreferrer">
        ${githubIconSvg}
        <span>${escapeHtml(ctaBtnText)}</span>
      </a>
      <span class="ars-cta-sub">${escapeHtml(ctaSubText)} · ${escapeHtml(RECEIPT_GITHUB_LABEL)}</span>
    </footer>
  </main>

  <div class="ars-tip" id="ars-tip" role="status" aria-live="polite"></div>
  <script>${buildShareRuntimeScript(pages.length)}</script>
</body>
</html>`;
}
