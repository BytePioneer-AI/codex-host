/** Circular Role portrait with a hairline accent ring and a caller-supplied fallback. */
import { useState, type ReactNode } from "react";
import clsx from "clsx";
import type { RoleAccentColor, RoleAvatar as RoleAvatarRef } from "@codexhost/shared-contracts";
import { ROLE_ACCENT_SWATCHES, roleAvatarUrl } from "./role-avatars.ts";
import css from "./RoleAvatar.module.css";

export interface RoleAvatarProps {
  avatar: RoleAvatarRef | string;
  hostId?: string | undefined;
  /** Tints the 1px ring; neutral when omitted. */
  accentColor?: RoleAccentColor | undefined;
  size?: number;
  /** Accessible name; decorative when omitted. */
  label?: string | undefined;
  title?: string | undefined;
  /** Rendered when the image cannot load (deleted custom file, offline). */
  fallback?: ReactNode;
  /** Soft squircle instead of a circle (gallery portraits). */
  shape?: "circle" | "squircle";
  className?: string | undefined;
}

export function RoleAvatar({
  avatar,
  hostId,
  accentColor,
  size = 22,
  label,
  title,
  fallback,
  shape = "circle",
  className,
}: RoleAvatarProps): ReactNode {
  const [failed, setFailed] = useState<string | null>(null);
  const src = roleAvatarUrl(avatar, hostId);
  const broken = failed === src || src === "";
  const ring = accentColor === undefined ? undefined : ROLE_ACCENT_SWATCHES[accentColor];
  return (
    <span
      className={clsx(css.avatar, shape === "squircle" && css.squircle, className)}
      style={{
        width: size,
        height: size,
        ...(ring === undefined ? {} : { ["--role-avatar-ring" as string]: ring }),
      }}
      title={title}
      {...(label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
      data-role-avatar=""
    >
      {broken ? (
        (fallback ?? <span className={css.placeholder} />)
      ) : (
        <img
          src={src}
          alt=""
          width={size}
          height={size}
          draggable={false}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(src)}
        />
      )}
    </span>
  );
}
