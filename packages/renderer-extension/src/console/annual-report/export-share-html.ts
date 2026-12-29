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
      z-index: 40;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: rgba(244, 238, 226, 0.88);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      transition: opacity 420ms cubic-bezier(0.22, 1, 0.36, 1) 280ms;
    }
    body[data-theme="night"] .ars-curtain {
      background: rgba(8, 18, 32, 0.88);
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
      filter: drop-shadow(0 24px 48px rgba(24, 18, 10, 0.26));
      animation: ars-ticket-in 420ms cubic-bezier(0.22, 1, 0.36, 1) both;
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
      padding: 26px 22px 22px;
      border-bottom: 0;
      border-radius: 28px 28px 0 0;
      transform-origin: 42% 100%;
    }
    .ars-ticket-lower {
      padding: 18px 22px 22px;
      border-top: 0;
      border-radius: 0 0 28px 28px;
      transform-origin: 85% 0%;
    }
    .ars-tear-seam {
      position: relative;
      height: 16px;
      margin: -8px 0;
      z-index: 3;
      display: flex;
      align-items: center;
      pointer-events: none;
    }
    .ars-tear-seam::before,
    .ars-tear-seam::after {
      content: "";
      position: absolute;
      top: 0;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: rgba(244, 238, 226, 0.96);
      border: 1px solid rgba(142, 124, 98, 0.34);
      box-sizing: border-box;
    }
    .ars-tear-seam::before { left: -8px; }
    .ars-tear-seam::after { right: -8px; }
    body[data-theme="night"] .ars-tear-seam::before,
    body[data-theme="night"] .ars-tear-seam::after {
      background: rgba(8, 18, 32, 0.96);
      border-color: rgba(148, 188, 230, 0.28);
    }
    .ars-tear-dashes {
      position: relative;
      width: calc(100% - 22px);
      height: 2px;
      margin: 0 auto;
      border-top: 2px dashed rgba(138, 122, 98, 0.45);
      transition: opacity 180ms ease 140ms;
    }
    body[data-theme="night"] .ars-tear-dashes {
      border-top-color: rgba(148, 188, 230, 0.36);
    }
    .ars-tear-beam {
      position: absolute;
      left: 10px;
      right: 10px;
      top: 50%;
      height: 2.5px;
      margin-top: -1.25px;
      border-radius: 999px;
      background: linear-gradient(90deg, transparent 0%, #e6a84c 55%, #fff5d4 100%);
      box-shadow: 0 0 12px rgba(240, 202, 114, 0.85);
      transform: scaleX(0);
      transform-origin: left center;
      opacity: 0;
    }
    .ars-curtain.is-tearing .ars-tear-beam {
      animation: ars-rip-beam 260ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    .ars-curtain.is-tearing .ars-tear-dashes {
      opacity: 0;
    }
    .ars-curtain.is-tearing .ars-ticket-lower {
      animation: ars-stub-rip 560ms cubic-bezier(0.32, 0.02, 0.22, 1) 120ms forwards;
    }
    .ars-curtain.is-tearing .ars-ticket-upper {
      animation: ars-upper-lift 520ms cubic-bezier(0.22, 1, 0.36, 1) 220ms forwards;
    }
    @keyframes ars-rip-beam {
      0% { opacity: 0.95; transform: scaleX(0); }
      75% { opacity: 1; transform: scaleX(1); }
      100% { opacity: 0; transform: scaleX(1); }
    }
    @keyframes ars-stub-rip {
      0% { opacity: 1; transform: translate3d(0, 0, 0) rotate(0deg); }
      18% { opacity: 1; transform: translate3d(4px, 10px, 0) rotate(2.2deg); }
      100% { opacity: 0; transform: translate3d(28px, 175px, 0) rotate(10.5deg); }
    }
    @keyframes ars-upper-lift {
      0% { opacity: 1; transform: translate3d(0, 0, 0) rotate(0deg) scale(1); }
      100% { opacity: 0; transform: translate3d(-10px, -86px, 0) rotate(-2.8deg) scale(0.96); }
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
      background: #efe9dc;
      border: 1px solid rgba(138, 122, 98, 0.28);
    }
    body[data-theme="night"] .ars-tear-line::before,
    body[data-theme="night"] .ars-tear-line::after {
      background: #081220;
      border-color: rgba(148, 188, 230, 0.26);
    }
    .ars-tear-line::before { left: -9px; }
    .ars-tear-line::after { right: -9px; }
    .ars-open-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      height: 44px;
      padding: 0 20px;
      border: 0;
      border-radius: 12px;
      font: inherit;
      font-size: 14px;
      font-weight: 800;
      color: #fffdf8;
      background: #2b6096;
      box-shadow: 0 10px 24px -8px rgba(43, 96, 150, 0.55);
      cursor: pointer;
      transition: transform 120ms ease, background-color 140ms ease, box-shadow 140ms ease;
    }
    body[data-theme="night"] .ars-open-btn {
      color: #162438;
      background: #f0ca72;
      box-shadow: 0 10px 26px -8px rgba(240, 202, 114, 0.45);
    }
    .ars-open-btn:hover { transform: translateY(-1px); filter: brightness(1.04); }
    .ars-open-btn:active { transform: scale(0.985); }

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
    var openBtn = curtain.querySelector('[data-ars-open]');
    var reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var tearing = false;
    var dismiss = function() {
      if (tearing) return;
      tearing = true;
      curtain.classList.add('is-tearing');
      curtain.classList.add('is-dismissed');
      window.setTimeout(function(){ if (curtain.parentNode) curtain.remove(); }, reducedMotion ? 120 : 780);
    };
    if (openBtn) openBtn.addEventListener('click', dismiss);
    curtain.addEventListener('click', function(ev){ if (ev.target === curtain) dismiss(); });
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
    ? `撕票开启 ${report.year} 年度手账`
    : `Tear Ticket · Open ${report.year} Journal`;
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
      </div>
      <div class="ars-tear-seam" aria-hidden="true">
        <span class="ars-tear-dashes"></span>
        <span class="ars-tear-beam"></span>
      </div>
      <div class="ars-ticket-lower">
        <button type="button" class="ars-open-btn" data-ars-open="true">${escapeHtml(openBtnLabel)}</button>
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
