/*
 * Pure helper utilities and lightweight Canvas 2D celebration fireworks for the Annual Journal
 * Share Modal (zero external dependencies; honors prefers-reduced-motion).
 */

import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_SHARE_RESERVED_SUBDOMAINS,
  normalizeArtifactShareSubdomain,
} from "@codexhost/shared-contracts";

const SHARE_STORAGE_KEY = "codexhost.annualReport.artifactShare.v1";
const RESERVED_SUBDOMAINS = new Set<string>(ARTIFACT_SHARE_RESERVED_SUBDOMAINS);

export interface StoredAnnualArtifactRef {
  readonly artifactId: string;
  readonly version: number;
}

export function readStoredAnnualArtifact(year: number): StoredAnnualArtifactRef | null {
  try {
    const raw = globalThis.localStorage?.getItem(SHARE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entry = parsed[String(year)];
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as { artifactId?: unknown }).artifactId === "string" &&
      typeof (entry as { version?: unknown }).version === "number"
    ) {
      return {
        artifactId: (entry as { artifactId: string }).artifactId,
        version: (entry as { version: number }).version,
      };
    }
  } catch {
    // Ignore storage read failures in private/sandboxed environments.
  }
  return null;
}

export function writeStoredAnnualArtifact(year: number, ref: StoredAnnualArtifactRef): void {
  try {
    const raw = globalThis.localStorage?.getItem(SHARE_STORAGE_KEY);
    const parsed =
      raw && typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : {};
    parsed[String(year)] = ref;
    globalThis.localStorage?.setItem(SHARE_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage write failures.
  }
}

/** Suggests a clean DNS subdomain slug from an account email prefix when valid. */
export function suggestSubdomainFromEmail(email: string | null | undefined): string {
  if (!email) return "";
  const localPart = email.split("@")[0] ?? "";
  const cleaned = localPart
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 24);
  if (cleaned.length < 3) return "";
  return normalizeArtifactShareSubdomain(cleaned) ?? "";
}

export type SubdomainCheckResult =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly issue: "empty" | "reserved" | "invalid" };

export function validateAnnualSubdomainInput(raw: string): SubdomainCheckResult {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return { ok: false, issue: "empty" };
  const normalized = normalizeArtifactShareSubdomain(trimmed);
  if (normalized === null) {
    return {
      ok: false,
      issue: RESERVED_SUBDOMAINS.has(trimmed) ? "reserved" : "invalid",
    };
  }
  return { ok: true, normalized };
}

export function isPathConflictError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /path.*(in use|taken|conflict|exists|occupied)|409/iu.test(msg);
}

export function isSubdomainTakenError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /subdomain.*(taken|exists|claimed|conflict|unavailable)|already.*claimed/iu.test(msg);
}

/** Returns true only when the error explicitly confirms the Artifact is missing or deleted. */
export function isArtifactNotFoundError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === ARTIFACT_ERROR_CODES.NOT_FOUND || code === ARTIFACT_ERROR_CODES.DELETED) {
      return true;
    }
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /\bartifact\s+(?:not\s+found|does\s+not\s+exist|deleted)\b/iu.test(msg);
}

export async function writeClipboardText(document: Document, text: string): Promise<boolean> {
  const view = document.defaultView ?? globalThis.window;
  const clipboard = view?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
  if (typeof clipboard?.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function extractCustomPathFromUrl(shareUrl: string): string | null {
  try {
    const pathname = new URL(shareUrl).pathname.replace(/^\/+|\/+$/gu, "");
    return pathname.length > 0 ? pathname : null;
  } catch {
    return null;
  }
}

export function formatSubdomainHint(check: SubdomainCheckResult, zh: boolean): string {
  if (check.ok) {
    return zh
      ? `可用格式：https://${check.normalized}.chost.page/`
      : `Valid format: https://${check.normalized}.chost.page/`;
  }
  if (check.issue === "reserved") {
    return zh ? "该名称为系统保留词，请换一个" : "This name is reserved — please choose another";
  }
  if (check.issue === "empty") {
    return zh
      ? "请输入 3–32 位小写字母、数字或连字符"
      : "Enter 3–32 lowercase letters, digits, or hyphens";
  }
  return zh
    ? "仅支持 3–32 位小写字母、数字与连字符，首尾不能为连字符"
    : "Use 3–32 lowercase letters, digits, or hyphens (no leading/trailing hyphen)";
}

/**
 * Fires three staggered warm celebratory Canvas 2D firework bursts over the modal backdrop
 * when a user claims their first personal CodexHost subdomain. Automatically skipped when
 * `prefers-reduced-motion: reduce` is enabled and cleaned up on completion or abort.
 */
export function launchCelebrationFireworks(
  document: Document,
  backdrop: HTMLElement,
  signal: AbortSignal,
): void {
  const view = document.defaultView ?? globalThis.window;
  if (
    typeof view?.requestAnimationFrame !== "function" ||
    (typeof view?.matchMedia === "function" &&
      view.matchMedia("(prefers-reduced-motion: reduce)").matches)
  ) {
    return;
  }

  const canvas = document.createElement("canvas");
  canvas.className = "ar-share-fireworks";
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const dpr = Math.min(2, view.devicePixelRatio || 1);
  const width = Math.max(360, view.innerWidth || 960);
  const height = Math.max(360, view.innerHeight || 720);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.scale(dpr, dpr);
  backdrop.append(canvas);

  const colors = ["#f4b942", "#e86f42", "#38b290", "#5596e6", "#f28482", "#f6d57e"];
  interface Spark {
    x: number;
    y: number;
    vx: number;
    vy: number;
    size: number;
    color: string;
    alpha: number;
    decay: number;
  }
  const sparks: Spark[] = [];

  const spawnBurst = (cx: number, cy: number, count: number): void => {
    for (let i = 0; i < count; i += 1) {
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.22;
      const speed = 1.9 + Math.random() * 4.4;
      sparks.push({
        x: cx,
        y: cy,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 0.7,
        size: 2.1 + Math.random() * 2.2,
        color: colors[i % colors.length]!,
        alpha: 1,
        decay: 0.011 + Math.random() * 0.008,
      });
    }
  };

  spawnBurst(width * 0.28, height * 0.28, 30);
  const timers: number[] = [
    view.setTimeout(() => spawnBurst(width * 0.72, height * 0.24, 30), 220),
    view.setTimeout(() => spawnBurst(width * 0.5, height * 0.18, 34), 460),
  ];

  let rafId = 0;
  const startedAt = performance.now();
  const cleanup = (): void => {
    for (const id of timers) view.clearTimeout(id);
    if (rafId) view.cancelAnimationFrame(rafId);
    canvas.remove();
  };
  signal.addEventListener("abort", cleanup, { once: true });

  const tick = (now: number): void => {
    if (signal.aborted || now - startedAt > 2_600) {
      cleanup();
      return;
    }
    ctx.clearRect(0, 0, width, height);
    let alive = 0;
    for (const p of sparks) {
      if (p.alpha <= 0.02) continue;
      alive += 1;
      p.x += p.vx;
      p.y += p.vy;
      p.vx *= 0.982;
      p.vy = p.vy * 0.982 + 0.085;
      p.alpha -= p.decay;
      ctx.globalAlpha = Math.max(0, p.alpha);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    if (alive === 0 && now - startedAt > 700) {
      cleanup();
      return;
    }
    rafId = view.requestAnimationFrame(tick);
  };
  rafId = view.requestAnimationFrame(tick);
}
