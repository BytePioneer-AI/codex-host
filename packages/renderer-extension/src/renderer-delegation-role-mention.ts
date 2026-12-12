/**
 * Role presentation, filtering, and avatar helpers for Codex Desktop's `#` menu.
 */
import { resolveBuiltinRoleAvatarUrl } from "./renderer-builtin-role-avatars.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const ROLE_AVATAR_SIZE = 20;
const ROLE_BADGE_GLYPH_SIZE = 14;
const SAFE_ROLE_AVATAR_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/u;

export function isSafeRoleAvatarDataUrl(value: unknown): value is string {
  return typeof value === "string" && SAFE_ROLE_AVATAR_DATA_URL_PATTERN.test(value);
}

/** Neutral ID-badge SVG data URL used as the default `::before` icon on Role chips. */
export const ROLE_BADGE_CHIP_ICON_DATA_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  `<svg xmlns="${SVG_NS}" viewBox="0 0 16 16" fill="none" stroke="#808080" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">` +
    `<rect x="2.75" y="2.75" width="10.5" height="11" rx="2.25"/>` +
    `<path d="M6.75 2.75h2.5"/>` +
    `<circle cx="8" cy="7.1" r="1.6"/>` +
    `<path d="M5.4 11.4c.5-1.15 1.45-1.75 2.6-1.75s2.1.6 2.6 1.75"/>` +
    `</svg>`,
)}`;

export interface RendererDelegationRoleTarget {
  slug: string;
  name: string;
  description: string;
  harnessId: string;
  harnessLabel: string;
  avatar: string;
  avatarUrl?: string;
}

/**
 * Filter Roles by name, slug, description, or Harness label.
 * Prefix matches on name or slug rank ahead of substring matches.
 */
export function filterDelegationRoles(
  roles: readonly RendererDelegationRoleTarget[],
  query: string,
): RendererDelegationRoleTarget[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...roles];
  const scored = roles.flatMap((role, index) => {
    const name = role.name.toLowerCase();
    const slug = role.slug.toLowerCase();
    const description = role.description.toLowerCase();
    const harnessLabel = role.harnessLabel.toLowerCase();
    const harnessId = role.harnessId.toLowerCase();
    const score =
      name.startsWith(needle) || slug.startsWith(needle)
        ? 2
        : name.includes(needle) ||
            slug.includes(needle) ||
            description.includes(needle) ||
            harnessLabel.includes(needle) ||
            harnessId.includes(needle)
          ? 1
          : 0;
    return score > 0 ? [{ role, score, index }] : [];
  });
  return scored
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ role }) => role);
}

/**
 * Strip Markdown link-breaking characters so serialized native `agentMention`
 * chips always match `stripDelegationMentions`.
 */
export function sanitizeRoleMentionLabel(name: string, fallbackSlug: string): string {
  const cleaned = name
    .replace(/[[\]()\n\r]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : fallbackSlug;
}

export function resolveRoleMentionAvatarUrl(
  role: Pick<RendererDelegationRoleTarget, "avatar" | "avatarUrl">,
  ownerWindow: Window | null | undefined,
): string {
  const direct = role.avatarUrl?.trim();
  if (direct) return direct;
  const builtin = resolveBuiltinRoleAvatarUrl(role.avatar, ownerWindow);
  if (builtin) return builtin;
  const resolver = (
    ownerWindow as
      | (Window & { __codexhostDesktopRoleAvatarUrlV1?: (avatar: string) => string })
      | null
      | undefined
  )?.__codexhostDesktopRoleAvatarUrlV1;
  const resolved = resolver?.(role.avatar)?.trim();
  return resolved ?? "";
}

function createRoleBadgeGlyph(ownerDocument: Document): SVGSVGElement {
  const svg = ownerDocument.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(ROLE_BADGE_GLYPH_SIZE));
  svg.setAttribute("height", String(ROLE_BADGE_GLYPH_SIZE));
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const rect = ownerDocument.createElementNS(SVG_NS, "rect");
  rect.setAttribute("x", "2.75");
  rect.setAttribute("y", "2.75");
  rect.setAttribute("width", "10.5");
  rect.setAttribute("height", "11");
  rect.setAttribute("rx", "2.25");
  svg.append(rect);

  const slot = ownerDocument.createElementNS(SVG_NS, "path");
  slot.setAttribute("d", "M6.75 2.75h2.5");
  svg.append(slot);

  const head = ownerDocument.createElementNS(SVG_NS, "circle");
  head.setAttribute("cx", "8");
  head.setAttribute("cy", "7.1");
  head.setAttribute("r", "1.6");
  svg.append(head);

  const shoulders = ownerDocument.createElementNS(SVG_NS, "path");
  shoulders.setAttribute("d", "M5.4 11.4c.5-1.15 1.45-1.75 2.6-1.75s2.1.6 2.6 1.75");
  svg.append(shoulders);

  return svg;
}

/** Circular portrait when resolved, or a crisp SVG badge fallback matching Web UI. */
export function createRoleMentionAvatar(ownerDocument: Document, avatarUrl: string): HTMLElement {
  if (avatarUrl) {
    const img = ownerDocument.createElement("img");
    img.src = avatarUrl;
    img.alt = "";
    img.draggable = false;
    img.setAttribute("aria-hidden", "true");
    Object.assign(img.style, {
      width: `${ROLE_AVATAR_SIZE}px`,
      height: `${ROLE_AVATAR_SIZE}px`,
      borderRadius: "9999px",
      objectFit: "cover",
      flex: "none",
    } satisfies Partial<CSSStyleDeclaration>);
    return img;
  }

  const badge = ownerDocument.createElement("span");
  badge.className = "border-default text-codex-description";
  badge.setAttribute("aria-hidden", "true");
  Object.assign(badge.style, {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
    width: `${ROLE_AVATAR_SIZE}px`,
    height: `${ROLE_AVATAR_SIZE}px`,
    borderRadius: "9999px",
    borderWidth: "1px",
    borderStyle: "solid",
    flex: "none",
  } satisfies Partial<CSSStyleDeclaration>);
  badge.append(createRoleBadgeGlyph(ownerDocument));
  return badge;
}
