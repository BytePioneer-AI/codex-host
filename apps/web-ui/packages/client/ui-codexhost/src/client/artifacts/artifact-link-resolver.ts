/** Markdown link resolver for `codexhost://artifact/<id>[?v=N][#<anchor>]` links. */
import { parseArtifactLink } from "@codexhost/shared-contracts/artifacts";
import type { MarkdownLinkResolver } from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore, type OpenArtifactRequest } from "./artifacts-store.ts";

/** Global pattern matching bare `codexhost://artifact/<id>[?v=N][#<anchor>]` links in prose. */
export const ARTIFACT_LINK_PATTERN =
  /codexhost:\/\/artifact\/art_[0-9A-HJKMNP-TV-Z]{26}(?:\?v=[1-9]\d*)?(?:#[^\s)\]>.,;!?]+)?/gu;

function combineAutoLinkPatterns(primary: RegExp | undefined, secondary: RegExp): RegExp {
  if (primary === undefined) return secondary;
  const flags = Array.from(new Set(`${primary.flags}${secondary.flags}g`.split(""))).join("");
  return new RegExp(`(?:${primary.source})|(?:${secondary.source})`, flags);
}

/**
 * Resolve a single `codexhost://artifact/<id>` href into an in-app navigation action.
 */
export function resolveArtifactHref(
  href: string,
  options: {
    readonly hostId?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly open?: ((request: OpenArtifactRequest) => void) | undefined;
  } = {},
): { readonly href: string; readonly open: () => void } | undefined {
  const parsed = parseArtifactLink(href);
  if (parsed === null) return undefined;
  const normalizedHostId =
    options.hostId !== undefined && options.hostId !== "local" ? options.hostId : undefined;
  const openTarget = options.open ?? ((request) => artifactsStore.openArtifact(request));
  return {
    href: href.trim(),
    open: () => {
      openTarget({
        artifactId: parsed.artifactId,
        ...(parsed.version !== undefined ? { version: parsed.version } : {}),
        ...(parsed.anchor !== undefined ? { anchor: parsed.anchor } : {}),
        ...(normalizedHostId !== undefined ? { hostId: normalizedHostId } : {}),
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      });
    },
  };
}

/**
 * Compose an existing Markdown link resolver (e.g. thread links) with artifact link resolution.
 */
export function composeArtifactLinkResolver(
  base: MarkdownLinkResolver | undefined,
  options: {
    readonly hostId?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly open?: ((request: OpenArtifactRequest) => void) | undefined;
  } = {},
): MarkdownLinkResolver {
  const resolver = (href: string) => {
    const artifact = resolveArtifactHref(href, options);
    if (artifact !== undefined) return artifact;
    return base?.(href);
  };
  return Object.assign(resolver, {
    autoLinkPattern: combineAutoLinkPatterns(base?.autoLinkPattern, ARTIFACT_LINK_PATTERN),
    ...(base?.subscribe !== undefined ? { subscribe: base.subscribe } : {}),
  });
}
