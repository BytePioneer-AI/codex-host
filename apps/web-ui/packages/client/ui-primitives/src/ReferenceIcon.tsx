import { useSyncExternalStore, type ReactNode } from "react";
import { stripDelegationMentions } from "@codexhost/shared-contracts/mentions";
import {
  ICON_MEDIUM_STROKE,
  ICON_REGULAR_STROKE,
  IconDataOutlineRegular,
  IconGlobeOutlineRegular,
  IconSkillOutlineRegular,
} from "./icons/index.tsx";
import { harnessIconSources } from "./harness-icon-sources.ts";
import { RemotePluginIcon } from "./RemotePluginIcon.tsx";
import { RoleAvatar } from "./RoleAvatar.tsx";
import { knownRoleAvatar, roleAvatarsVersion, subscribeRoleAvatars } from "./role-avatars.ts";
import type { IconProps } from "./icons/props.ts";
import {
  BrowseOutlineArtwork,
  ChatLinesOutlineArtwork,
  FolderCloseArtwork,
} from "./icons/shared-artwork.tsx";

/** Neutral ID-badge glyph for a Role this page no longer knows. */
export function RoleBadgeGlyph({ size = 16, className }: IconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="2.75" y="2.75" width="10.5" height="11" rx="2.25" />
      <path d="M6.75 2.75h2.5" />
      <circle cx="8" cy="7.1" r="1.6" />
      <path d="M5.4 11.4c.5-1.15 1.45-1.75 2.6-1.75s2.1.6 2.6 1.75" />
    </svg>
  );
}

/** Reference domains with distinct composer and transcript glyphs. */
export type ReferenceIconKind = "session" | "file" | "folder" | "skill";

/** Props shared by inline reference glyphs. */
export interface ReferenceIconProps extends IconProps {
  kind: ReferenceIconKind;
  /** Original reference carrier, when the session glyph can resolve a Harness identity. */
  reference?: string | undefined;
}

interface WeightedReferenceIconProps extends ReferenceIconProps {
  strokeWidth: number;
}

/**
 * Render the icon that identifies one inline reference domain.
 * @param props - Reference kind, optional size, and optional CSS class.
 * @returns The corresponding decorative current-color SVG glyph.
 */
function ReferenceIconArtwork({
  kind,
  size = 16,
  className,
  strokeWidth,
  reference,
}: WeightedReferenceIconProps): ReactNode {
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion);
  if (kind === "session" && reference !== undefined) {
    const { text, mentions } = stripDelegationMentions(reference);
    const mention = mentions[0];
    if (mention && mentions.length === 1 && text === `@${mention.label}`) {
      if (mention.roleSlug !== undefined) {
        const role = knownRoleAvatar(mention.roleSlug);
        const glyph = <RoleBadgeGlyph size={size} className={className} />;
        return role === undefined ? (
          glyph
        ) : (
          <RoleAvatar
            avatar={role.avatar}
            accentColor={role.accentColor}
            size={size}
            className={className}
            fallback={glyph}
          />
        );
      }
      if (mention.harnessId !== undefined) {
        const icon = harnessIconSources(mention.harnessId, mention.hostId);
        return (
          <RemotePluginIcon
            id={mention.harnessId}
            src={icon.src}
            presentationUrl={icon.presentationUrl}
            size={size}
            className={className}
            fallback={<IconDataOutlineRegular size={size} className={className} />}
          />
        );
      }
      if (mention.hostId !== undefined) {
        return <IconGlobeOutlineRegular size={size} className={className} />;
      }
    }
  }
  switch (kind) {
    case "skill":
      return <IconSkillOutlineRegular size={size} className={className} />;
    case "session":
      return (
        <ChatLinesOutlineArtwork size={size} className={className} strokeWidth={strokeWidth} />
      );
    case "file":
      return <BrowseOutlineArtwork size={size} className={className} strokeWidth={strokeWidth} />;
    case "folder":
      return <FolderCloseArtwork size={size} className={className} strokeWidth={strokeWidth} />;
  }
}

/**
 * Render a regular one-pixel reference icon.
 * @param props - Reference kind, size, and optional class.
 * @returns The regular decorative reference glyph.
 */
export function ReferenceIconRegular(props: ReferenceIconProps): ReactNode {
  return <ReferenceIconArtwork {...props} strokeWidth={ICON_REGULAR_STROKE} />;
}

/**
 * Render a medium 1.3px reference icon.
 * @param props - Reference kind, size, and optional class.
 * @returns The medium decorative reference glyph.
 */
export function ReferenceIconMedium(props: ReferenceIconProps): ReactNode {
  return <ReferenceIconArtwork {...props} strokeWidth={ICON_MEDIUM_STROKE} />;
}
