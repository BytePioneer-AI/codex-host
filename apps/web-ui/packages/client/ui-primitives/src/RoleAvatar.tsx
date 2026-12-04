/** Circular Role portrait with a hairline accent ring and a caller-supplied fallback. */
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { RoleAccentColor, RoleAvatar as RoleAvatarRef } from "@codexhost/shared-contracts";
import { ROLE_ACCENT_SWATCHES, roleAvatarUrl } from "./role-avatars.ts";
import css from "./RoleAvatar.module.css";

const PEER_AVATAR_RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;

export interface RoleAvatarProps {
  avatar: RoleAvatarRef | string;
  hostId?: string | undefined;
  /** False when the owning remote Peer is known offline; clears failure state on reconnect. */
  hostOnline?: boolean | undefined;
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
  hostOnline,
  accentColor,
  size = 22,
  label,
  title,
  fallback,
  shape = "circle",
  className,
}: RoleAvatarProps): ReactNode {
  const [failed, setFailed] = useState<string | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const src = roleAvatarUrl(avatar, hostId);
  const isPeerCustom = src.startsWith("role-avatars/peer/");
  const peerOffline = isPeerCustom && hostOnline === false;
  const failedCurrent = failed === src;

  useEffect(() => {
    setFailed(null);
    setRetryAttempt(0);
  }, [src, peerOffline]);

  useEffect(() => {
    if (!isPeerCustom || peerOffline || !failedCurrent) return;
    const delay = PEER_AVATAR_RETRY_DELAYS_MS[retryAttempt];
    const onOnline = () => {
      setRetryAttempt(0);
      setFailed(null);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("online", onOnline);
    }
    const timer =
      delay === undefined
        ? undefined
        : setTimeout(() => {
            setRetryAttempt((count) => count + 1);
            setFailed(null);
          }, delay);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
      }
    };
  }, [failedCurrent, isPeerCustom, peerOffline, retryAttempt]);

  const broken = peerOffline || failedCurrent || src === "";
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
