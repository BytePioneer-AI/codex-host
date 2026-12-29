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
 * Fires six staggered celebratory Canvas 2D firework bursts with soft comet trails and
 * lingering embers (~4.5s total) over the modal backdrop when a user claims their first
 * personal CodexHost subdomain. Automatically skipped under `prefers-reduced-motion: reduce`
 * and cleaned up on completion or abort.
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

  const colors = ["#f4b942", "#f6d57e", "#e86f42", "#38b290", "#5596e6", "#f28482", "#fff1c1"];
  interface Spark {
    x: number;
    y: number;
    px: number;
    py: number;
    vx: number;
    vy: number;
    size: number;
    color: string;
    alpha: number;
    decay: number;
    twinklePhase: number;
  }
  interface FlashHalo {
    x: number;
    y: number;
    radius: number;
    maxRadius: number;
    color: string;
    alpha: number;
  }
  const sparks: Spark[] = [];
  const halos: FlashHalo[] = [];

  const spawnBurst = (cx: number, cy: number, count: number, scale = 1): void => {
    const primaryColor = colors[Math.floor(Math.random() * colors.length)] ?? "#f4b942";
    halos.push({
      x: cx,
      y: cy,
      radius: 8,
      maxRadius: 56 * scale,
      color: primaryColor,
      alpha: 0.42,
    });
    for (let i = 0; i < count; i += 1) {
      const outerRing = i % 3 !== 0;
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.24;
      const speed = (outerRing ? 2.4 + Math.random() * 3.8 : 1.1 + Math.random() * 1.9) * scale;
      sparks.push({
        x: cx,
        y: cy,
        px: cx,
        py: cy,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 0.85 * scale,
        size: (outerRing ? 2.1 + Math.random() * 2.0 : 1.6 + Math.random() * 1.4) * scale,
        color: colors[(i + Math.floor(Math.random() * 2)) % colors.length]!,
        alpha: 1,
        decay: 0.0052 + Math.random() * 0.0042,
        twinklePhase: Math.random() * Math.PI * 2,
      });
    }
  };

  spawnBurst(width * 0.26, height * 0.28, 34, 1.0);
  const timers: number[] = [
    view.setTimeout(() => spawnBurst(width * 0.74, height * 0.24, 34, 1.05), 340),
    view.setTimeout(() => spawnBurst(width * 0.5, height * 0.17, 42, 1.15), 720),
    view.setTimeout(() => spawnBurst(width * 0.2, height * 0.42, 30, 0.95), 1_160),
    view.setTimeout(() => spawnBurst(width * 0.8, height * 0.38, 30, 0.95), 1_600),
    view.setTimeout(() => spawnBurst(width * 0.5, height * 0.24, 48, 1.25), 2_050),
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
    const elapsed = now - startedAt;
    if (signal.aborted || elapsed > 5_600) {
      cleanup();
      return;
    }
    ctx.clearRect(0, 0, width, height);

    for (const halo of halos) {
      if (halo.alpha <= 0.01) continue;
      halo.radius += (halo.maxRadius - halo.radius) * 0.16;
      halo.alpha *= 0.89;
      ctx.globalAlpha = Math.max(0, halo.alpha);
      const grad = ctx.createRadialGradient(halo.x, halo.y, 0, halo.x, halo.y, halo.radius);
      grad.addColorStop(0, halo.color);
      grad.addColorStop(1, "transparent");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(halo.x, halo.y, halo.radius, 0, Math.PI * 2);
      ctx.fill();
    }

    let alive = 0;
    for (const p of sparks) {
      if (p.alpha <= 0.02) continue;
      alive += 1;
      p.px = p.x;
      p.py = p.y;
      p.x += p.vx;
      p.y += p.vy;
      p.vx *= 0.986;
      p.vy = p.vy * 0.986 + 0.055;
      p.alpha -= p.decay;
      const shimmer = p.alpha < 0.45 ? 0.65 + 0.35 * Math.sin(elapsed * 0.03 + p.twinklePhase) : 1;
      const drawAlpha = Math.max(0, p.alpha * shimmer);

      ctx.globalAlpha = drawAlpha * 0.55;
      ctx.strokeStyle = p.color;
      ctx.lineWidth = Math.max(1, p.size * 0.72);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(p.px, p.py);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();

      ctx.globalAlpha = drawAlpha;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    if (alive === 0 && elapsed > 2_400) {
      cleanup();
      return;
    }
    rafId = view.requestAnimationFrame(tick);
  };
  rafId = view.requestAnimationFrame(tick);
}
