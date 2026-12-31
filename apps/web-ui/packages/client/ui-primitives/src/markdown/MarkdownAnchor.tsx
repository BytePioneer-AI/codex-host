/** Safe Markdown anchors and owner-selected bare application links. */
import { Fragment, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { parseArtifactLink } from "@codexhost/shared-contracts/artifacts";
import { LinkIconMedium } from "../LinkIcon.tsx";
import { useMarkdownDelegate } from "./MarkdownDelegate.tsx";
import { linkContextMenuProps } from "./link-context-menu.ts";
import css from "./MarkdownText.module.css";

export function sanitizeMarkdownUrl(url: string): string {
  try {
    switch (new URL(url).protocol) {
      case "http:":
      case "https:":
      case "mailto:":
        return url;
      default:
        return "";
    }
  } catch {
    return "";
  }
}

/** Allow a resolved `codexhost://artifact/<id>` destination strictly for in-app navigation. */
export function isSafeArtifactResolvedHref(url: string | undefined): boolean {
  return url !== undefined && parseArtifactLink(url) !== null;
}

const noLinkChanges = () => () => {};

const LEADING_GLYPH_ANCHOR = /^[\p{P}\p{S}]*[^\s]/u;

/**
 * Glue a leading link icon to the start of a string child so line wrapping
 * never strands the icon alone at the end of a line, without inserting
 * invisible characters into copied text.
 */
export function withLeadingGlyph(icon: ReactNode, children: readonly ReactNode[]): ReactNode {
  const first = children[0];
  if (typeof first === "string" && first.length > 0) {
    const lead = LEADING_GLYPH_ANCHOR.exec(first)?.[0];
    if (lead !== undefined && lead.length > 0) {
      return (
        <>
          <span className={css.linkLead}>
            {icon}
            {lead}
          </span>
          {first.slice(lead.length)}
          {children.slice(1)}
        </>
      );
    }
  }
  return (
    <>
      {icon}
      {children}
    </>
  );
}

/** Owner-resolved links still require a browser-safe destination. */
export function MarkdownAnchor({
  href,
  glyph,
  children,
}: {
  readonly href: string;
  readonly glyph: boolean;
  readonly children: ReactNode[];
}): ReactNode {
  const { openExternalLink, onLinkContextMenu, resolveLink } = useMarkdownDelegate();
  const destination = () => resolveLink?.(href)?.href;
  const resolvedHref = useSyncExternalStore(
    resolveLink?.subscribe ?? noLinkChanges,
    destination,
    destination,
  );
  const artifactResolved = isSafeArtifactResolvedHref(resolvedHref);
  const safeHref = artifactResolved
    ? (resolvedHref as string)
    : sanitizeMarkdownUrl(resolvedHref ?? href);
  if (safeHref === "") return <>{children}</>;
  const external =
    !artifactResolved &&
    resolvedHref === undefined &&
    ["http:", "https:"].includes(new URL(safeHref).protocol);
  const open =
    resolvedHref !== undefined
      ? () => resolveLink?.(href)?.open()
      : external && openExternalLink !== undefined
        ? () => openExternalLink(safeHref)
        : undefined;
  return (
    <a
      href={artifactResolved ? `#artifact-${encodeURIComponent(safeHref)}` : safeHref}
      {...(artifactResolved ? { "data-artifact-link": safeHref } : {})}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      {...linkContextMenuProps(external ? onLinkContextMenu : undefined, {
        kind: "web",
        href: safeHref,
      })}
      onClick={
        open === undefined
          ? undefined
          : (event) => {
              if (artifactResolved) {
                event.preventDefault();
                if (event.button === 0) open();
                return;
              }
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              open();
            }
      }
    >
      {glyph
        ? withLeadingGlyph(
            <LinkIconMedium
              kind={artifactResolved ? "document" : "url"}
              href={safeHref}
              className={css.linkIcon}
            />,
            children,
          )
        : children}
    </a>
  );
}

/** Only text nodes outside existing links reach this component; code stays literal. */
export function MarkdownTextLinks({ value }: { readonly value: string }): ReactNode {
  const { resolveLink } = useMarkdownDelegate();
  const pattern = resolveLink?.autoLinkPattern;
  if (pattern === undefined) return value;
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of value.matchAll(pattern)) {
    const href = match[1] ?? match[0];
    if (!href) continue;
    const start = match.index + (match[0].length - href.length);
    parts.push(value.slice(offset, start));
    parts.push(
      <MarkdownAnchor key={start} href={href} glyph={false}>
        {[href]}
      </MarkdownAnchor>,
    );
    offset = start + href.length;
  }
  if (offset === 0) return value;
  parts.push(value.slice(offset));
  return <Fragment>{parts}</Fragment>;
}
